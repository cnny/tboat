import { useState } from 'react'
import type { TboatUser } from '../../shared/types'

export function AccountAvatar({ user, className }: { user: TboatUser; className: string }) {
  const [failedUrl, setFailedUrl] = useState<string>()
  const name = user.displayName.trim() || user.email
  const initials = name.split(/\s+/).slice(0, 2).map(part => Array.from(part)[0]).join('').toUpperCase()

  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-[var(--brand)] font-medium text-[var(--brand-fg)] ${className}`}
    >
      {user.avatarUrl && user.avatarUrl !== failedUrl ? (
        <img
          className="size-full object-cover"
          alt=""
          referrerPolicy="no-referrer"
          src={user.avatarUrl}
          onError={() => setFailedUrl(user.avatarUrl ?? undefined)}
        />
      ) : initials}
    </span>
  )
}
