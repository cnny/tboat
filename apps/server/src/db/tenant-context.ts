import { AsyncLocalStorage } from 'node:async_hooks';
import type postgres from 'postgres';
import type { Database, DbTransaction } from './index.js';

export interface ActiveTenantTxStore {
  teamId: string;
  db: DbTransaction;
  sql: postgres.TransactionSql | null;
}

export const tenantTxStorage = new AsyncLocalStorage<ActiveTenantTxStore>();

export function getActiveTenantTx(): ActiveTenantTxStore | undefined {
  return tenantTxStorage.getStore();
}

export function extractPostgresTxClient(
  tx: DbTransaction,
): postgres.TransactionSql | null {
  const session = (tx as unknown as { session?: { client?: postgres.TransactionSql } })
    .session;
  return session?.client ?? null;
}

export function runWithTenantTxStore<T>(
  store: ActiveTenantTxStore,
  fn: () => Promise<T>,
): Promise<T> {
  return tenantTxStorage.run(store, fn);
}

/**
 * Returns a Drizzle `Database` proxy that transparently delegates every query
 * and nested `.transaction()` (via PG SAVEPOINT) to the active request-scoped
 * RLS transaction when inside `tenantTxStorage`, falling back to `rawDb`
 * outside tenant transactions.
 */
export function createTenantAwareDbProxy(rawDb: Database): Database {
  return new Proxy(rawDb, {
    get(target, prop, receiver) {
      const store = tenantTxStorage.getStore();
      const activeTarget = (store?.db ?? target) as unknown as Record<
        PropertyKey,
        unknown
      >;
      if (prop === 'transaction' && store) {
        return async (
          fn: (tx: DbTransaction) => Promise<unknown>,
          ...rest: unknown[]
        ) => {
          const txMethod = store.db.transaction as unknown as (
            cb: (innerTx: DbTransaction) => Promise<unknown>,
            ...args: unknown[]
          ) => Promise<unknown>;
          return txMethod.call(
            store.db,
            async (innerTx: DbTransaction) => {
              const innerSql = extractPostgresTxClient(innerTx) ?? store.sql;
              return tenantTxStorage.run(
                { teamId: store.teamId, db: innerTx, sql: innerSql },
                () => fn(innerTx),
              );
            },
            ...rest,
          );
        };
      }
      const value = Reflect.get(
        activeTarget,
        prop,
        store ? activeTarget : receiver,
      );
      if (typeof value === 'function') {
        return value.bind(activeTarget);
      }
      return value;
    },
  });
}

/**
 * Returns a `postgres.Sql` proxy that transparently forwards tagged-template
 * queries, `.unsafe()`, and `.begin()` (translated into `.savepoint()`) to the
 * active tenant RLS transaction connection when inside `tenantTxStorage`.
 * Pool-level methods like `.listen()`, `.reserve()`, and `.end()` stay bound
 * to `rawSql`.
 */
export function createTenantAwareSqlProxy(rawSql: postgres.Sql): postgres.Sql {
  return new Proxy(rawSql, {
    apply(target, thisArg, argArray) {
      const store = tenantTxStorage.getStore();
      if (store?.sql) {
        return Reflect.apply(
          store.sql as unknown as (...args: unknown[]) => unknown,
          thisArg,
          argArray,
        );
      }
      return Reflect.apply(
        target as unknown as (...args: unknown[]) => unknown,
        thisArg,
        argArray,
      );
    },
    get(target, prop, receiver) {
      if (prop === 'listen' || prop === 'end' || prop === 'reserve') {
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      }
      const store = tenantTxStorage.getStore();
      if (store?.sql) {
        if (prop === 'begin') {
          return (
            arg1: unknown,
            arg2?: unknown,
          ) => {
            const cb = (typeof arg1 === 'function' ? arg1 : arg2) as (
              tx: postgres.TransactionSql,
            ) => Promise<unknown>;
            return store.sql!.savepoint(async (innerSql) => {
              return tenantTxStorage.run(
                { teamId: store.teamId, db: store.db, sql: innerSql },
                () => cb(innerSql),
              );
            });
          };
        }
        const val = Reflect.get(
          store.sql as unknown as Record<PropertyKey, unknown>,
          prop,
          store.sql,
        );
        if (val !== undefined) {
          return typeof val === 'function' ? val.bind(store.sql) : val;
        }
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}
