<div dir="rtl">

# TBoat — بيئة عمل برمجة متعددة الوكلاء بالذكاء الاصطناعي ووكيل الفريق (Team Agent)

</div>

<p align="center" dir="rtl">
  <strong>شغّل أكثر من 11 وكيلاً محلياً للبرمجة بالذكاء الاصطناعي بالتوازي — مع تعاون جماعي مدمج وقاعدة معرفة مؤسسية ذاتية التطور.</strong>
</p>

<p align="center">
  <a href="https://www.tboat.work"><img src="https://img.shields.io/badge/Website-tboat.work-0f172a.svg" alt="Website" /></a>
  <a href="https://console.tboat.work"><img src="https://img.shields.io/badge/Hosted%20Cloud-console.tboat.work-2563eb.svg" alt="Hosted Cloud" /></a>
  <a href="https://github.com/cnny/tboat/releases/latest"><img src="https://img.shields.io/github/v/release/cnny/tboat?label=Desktop%20Release&color=0d9488" alt="Latest Release" /></a>
  <a href="https://github.com/cnny/tboat/actions/workflows/ci.yml"><img src="https://github.com/cnny/tboat/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-blue.svg" alt="License" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg?logo=node.js&logoColor=white" alt="Node.js >= 22" /></a>
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="./README.zh-TW.md">繁體中文</a> ·
  <a href="./README.ja.md">日本語</a> ·
  <a href="./README.ko.md">한국어</a> ·
  <a href="./README.es.md">Español</a><br />
  <a href="./README.fr.md">Français</a> ·
  <a href="./README.de.md">Deutsch</a> ·
  <a href="./README.pt-BR.md">Português (Brasil)</a> ·
  <a href="./README.ru.md">Русский</a> ·
  <a href="./README.it.md">Italiano</a> ·
  <strong>العربية</strong>
</p>

<p align="center" dir="rtl">
  <a href="https://www.tboat.work">الموقع الرسمي</a> ·
  <a href="https://console.tboat.work">إنشاء فريق سحابي مجاني</a> ·
  <a href="https://github.com/cnny/tboat/releases/latest">تنزيل تطبيق سطح المكتب</a> ·
  <a href="#self-hosted-deployment-guide">النشر الذاتي (Self-Hosted)</a> ·
  <a href="./CONTRIBUTING.md">المساهمة</a> ·
  <a href="./SECURITY.md">الأمان</a>
</p>

<div dir="rtl">

![بيئة عمل TBoat للبرمجة متعددة الوكلاء بالذكاء الاصطناعي — وكلاء فرعيون عابرون للمحركات بالتوازي داخل Git worktrees معزولة مع مراجعة الفروقات السطرية حسب المقطع](./docs/screenshots/workbench-multi-agent.png)

*يقوم Codex بتنسيق وكلاء فرعيين متوازيين من Claude Code وAntigravity داخل Git worktree معزول — مع استرجاع ذاكرة الفريق، ومراجعة الفروقات السطرية، وتغييرات Git، والطرفية، والمتصفح المدمج.*

---

## ما هو TBoat؟

**TBoat** هو **بيئة عمل سطح مكتب مفتوحة المصدر للبرمجة متعددة الوكلاء بالذكاء الاصطناعي** (بروح Orca وT3 Code)، بُنيت من الأساس بوصفها **Team Agent** لفرق هندسة البرمجيات:

1. **بيئة عمل برمجة متعددة الوكلاء بالذكاء الاصطناعي**: مساحة عمل موحدة على سطح المكتب لتشغيل وتنسيق **11 وكيلاً محلياً مدمجاً للبرمجة** (**Codex، Claude Code، Antigravity، Cursor، OpenCode، GitHub Copilot، Kimi Code، Kiro، Hermes، WorkBuddy، Qoder**) بالإضافة إلى وكلاء **ACP** المخصصين — مع بيئات **Git worktrees** معزولة، ووكلاء فرعيين متوازيين عبر محركات متعددة، ومراجعة فروقات سطرية حسب المقطع (`inline hunk diff`)، وطرفية مدمجة، ومتصفح مدمج.
2. **وكيل الفريق (Team Agent) — التعاون الجماعي وقاعدة المعرفة المؤسسية ذاتية التطور**: ينقل البرمجة متعددة الوكلاء إلى ما هو أبعد من التطوير الفردي. تنسّق الفرق مسارات عمل متوازية موجهة بالمتطلبات (**المنتج ← الواجهة الأمامية والخلفية بالتوازي ← ضمان الجودة**) داخل محادثة جماعية مثبّتة لكل متطلب، بينما يستخلص الوكلاء تلقائياً قواعد العمل الموثّقة، والقرارات المعمارية، والمزالق الشائعة، وأدلة التنفيذ المختبرة إلى **رسم بياني معرفي لذاكرة الفريق (Team Memory Knowledge Graph)** بصلاحيات محددة النطاق، وإلى **مهارات فريق (Team Skills)** قابلة لإعادة الاستخدام تُزامن أصلياً مع وكلاء البرمجة المحليين لكل زميل عبر بروتوكول MCP.

> **محلي أولاً ودون خادم نماذج لغوية (`Local-First & Zero-LLM-Server`)**: يستخدم كل عضو في الفريق اشتراكاته المحلية الحالية لأدوات CLI (نموذج BYOS). تبقى الموجهات (Prompts) وتعديلات الملفات وفروقات Git ومفاتيح API حصراً على جهاز كل مطور — لا يحتفظ خادم TBoat بأي **مفاتيح API للنماذج اللغوية** ولا يخزّن شيفرتك المصدرية مطلقاً.

---

## بيئة عمل برمجة متعددة الوكلاء بالذكاء الاصطناعي

استخدم بيئة عمل سطح مكتب واحدة ومركّزة بدلاً من التنقل بين ألسنة طرفية مبعثرة ونوافذ محادثة معزولة:

- **11 وكيلاً مدمجاً للبرمجة + بروتوكول ACP مخصص**: اربط **Codex وClaude Code وAntigravity (`agy`) وCursor وOpenCode وGitHub Copilot وKimi Code وKiro وHermes وWorkBuddy وQoder**، أو أضف أي وكيل مخصص عبر **ACP** (Agent Client Protocol). اختر الوكيل والنموذج لكل محادثة، أو بدّل الوكيل في منتصف الجلسة مع تسليم تلقائي للسياق.
- **وكلاء فرعيون عابرون للمحركات وبيئات Git Worktrees معزولة**: شغّل عدة وكلاء برمجة بالتوازي داخل **Git worktrees** منفصلة — مثلاً اجعل Codex ينسّق بين Claude Code وAntigravity للتنفيذ المتوازي، أو اطلب من وكيل ثانٍ إجراء مراجعة شيفرة للقراءة فقط في المرحلة نفسها.
- **مراجعة فروقات وطرفية ومتصفح مدمجة**: افحص التعديلات سطراً بسطر عبر **مراجعة فروقات Git السطرية حسب المقطع** (أضف أو تجاهل مقاطع فردية في Staging)، وشغّل الاختبارات في الطرفية المدمجة، وعاين التطبيقات المحلية في المتصفح المدمج (مع إرسال عناصر DOM مباشرة إلى المحادثة)، واربط عدة مستودعات بمهمة واحدة، وجدول فحوصات دورية للوكلاء.

![مزودو الوكلاء المتعددين في TBoat — 11 وكيلاً محلياً مدمجاً للبرمجة بالإضافة إلى تكامل ACP مخصص](./docs/screenshots/multi-agent-providers.png)

*أحضر وكلاء البرمجة المحليين واشتراكاتك الخاصة — أدر جميع المزودين الـ 11 المدمجين، ووكلاء ACP المخصصين، وحصص الاستخدام اللحظية، والحسابات المتعددة من مكان واحد.*

---

## وكيل الفريق (Team Agent): تعاون هندسي متوازٍ

تتوقف معظم أدوات البرمجة بالذكاء الاصطناعي عند حاسوب المطور الفردي. يربط TBoat الوكلاء المحليين لفريقك حول متطلبات هندسية مشتركة دون مركزة الشيفرة المصدرية أو مفاتيح النماذج:

- **مسارات عمل متوازية موجهة بالمتطلبات**: قسّم المتطلب إلى مراحل متوازية (**تصميم المنتج ← الواجهة الأمامية والخلفية بالتوازي ← ضمان الجودة والاعتماد**) مع تخطيط السبرنتات والأولويات ومواعيد التسليم ورؤية فورية على اللوحة توضّح من يعمل حالياً ومن ينتظر.
- **محادثة جماعية مثبّتة للمتطلب و`@TBoat Assistant`**: يمتلك كل متطلب محادثة جماعية دائمة (`distributed_local`) يتفق فيها أعضاء الفريق و`@TBoat Assistant` على النطاق وأسماء حقول API ومعايير القبول، بينما ينفّذ المطورون التعديلات محلياً في جلسات مراحلهم الخاصة.
- **تسليم تفاعلي بين المراحل وتنبيهات تغيير العقود البرمجية**: يحافظ الوكلاء على تحديث ملاحظات المراحل ويصوغون ملخصات تسليم منظمة لفريق QA. وعند تغيير عقد API أو معيار قبول، ينبّه TBoat المراحل المتأثرة فقط ويتتبع التأكيدات مباشرة داخل المحادثة.
- **فرز محلي خاص بالذكاء الاصطناعي**: اسأل وكيلك المحلي عن تأثير رسالة زميل أو تعديل متطلب على قاعدة شيفرتك — لا يرى التحليل سواك قبل أن تقرر كيفية الرد.

![التعاون الجماعي في TBoat — مسار متطلبات بمراحل متوازية ومحادثة جماعية مثبّتة للمتطلب وبطاقة تسليم تفاعلية بين المراحل](./docs/screenshots/team-requirements-chat.png)

*متطلب واحد يُبنى بالتوازي — يتابع فريق المنتج والواجهة الأمامية والخلفية وضمان الجودة مراحلهم عبر مسار السبرنت مع التعاون عبر `@TBoat Assistant` وتسليم المراحل داخل المحادثة الجماعية المثبّتة.*

---

## قاعدة معرفة مؤسسية ذاتية التطور

حوّل العمل الهندسي اليومي إلى ذكاء جماعي مستدام يتراكم تلقائياً عبر السبرنتات وأعضاء الفريق.

### الرسم البياني المعرفي لذاكرة الفريق (Team Memory Knowledge Graph)

- **استخلاص تلقائي من العمل الفعلي**: أثناء تنفيذ الفريق للميزات ومعالجة مشكلات التكامل واجتياز اختبارات QA، يلتقط الوكلاء تلقائياً قواعد العمل الموثّقة والقرارات المعمارية والمزالق المعروفة ويحدّثونها في الذاكرة المشتركة — مع سجل إصدارات كامل، وتتبع مصدر المساهمين، والإبلاغ عن التعارضات، والقفل والاستعادة من قِبل المشرفين.
- **صلاحيات محددة النطاق على 4 طبقات**: تبقى الذاكرة **الشخصية (Personal)** حصراً على جهازك؛ بينما تُشارك طبقات **المشروع (Project)** و**القسم (Department)** و**الشركة (Company)** وفق نطاق صلاحيات كل عضو، بحيث لا يسترجع الوكلاء إلا ما يُسمح لذلك العضو برؤيته.
- **بحث هجين ثنائي اللغة وفاحص أسرار**: محرك استرجاع هجين حتمي ثنائي اللغة (CJK + لاتيني) بأبعاد 384 (`pgvector`) مدمج مع فاحص أسرار تلقائي يمنع تسلّل بيانات الاعتماد الحساسة قبل دخولها الذاكرة المشتركة.

![قاعدة المعرفة المؤسسية في TBoat — رسم بياني معرفي تفاعلي لذاكرة الفريق موزع على طبقات الشركة والقسم والمشروع](./docs/screenshots/enterprise-knowledge-graph.png)

*استكشف وأدر الرسم البياني المعرفي الحي لذاكرة فريق مؤسستك عبر طبقات الشركة والقسم والمشروع مع وسوم المجالات والتجمعات المرتبطة وسجل الإصدارات الكامل.*

### مهارات فريق قابلة لإعادة الاستخدام (MCP Progressive Disclosure)

- **من خطوات مختبرة إلى أدلة تنفيذ منشورة**: يحوّل الوكلاء فحوصات التراجع المتكررة وقوائم التحقق الخاصة بالإصدارات وسير العمل الموثّق إلى **حزم مهارات (Skill Bundles)** مرقّمة بالإصدار وموقّعة تشفيرياً، تحكمها سياسة المراجعة والنشر في فريقك.
- **إدراك الانحراف (Drift-Aware) ومزامنة أصلية عبر MCP**: ترتبط المهارات بذكريات الفريق التي تعتمد عليها — لتنبيه فريقك بمراجعة أي مهارة فور تغيّر قاعدة أساسية أو انتهاء صلاحيتها — وتُسلَّم عند الطلب إلى وكلاء البرمجة المحليين لكل زميل عبر Streamable HTTP **`/mcp`** بأسلوب الكشف التدريجي (Progressive Disclosure).

![مكتبة مهارات الفريق في TBoat — مهارات فريق قابلة لإعادة الاستخدام مستخلصة عبر الوكلاء مع المحركات المستهدفة وتتبع الاستخدام وذكريات الفريق المرتبطة](./docs/screenshots/team-skills-library.png)

*اعتمدها مرة واحدة وأعد استخدامها في كل مكان — تتتبع مهارات الفريق المستخلصة بالوكلاء نتائج الاستخدام، وترتبط بذكريات الفريق، وتُحزَم في حزم موقّعة قابلة للفحص، وتُزامن أصلياً عبر MCP.*

---

## أمان Local-First وZero-LLM-Server

صُمّمت طبقة التعاون والمعرفة في TBoat لتبقى خارج مسار شيفرتك المصدرية وفواتير النماذج اللغوية تماماً:

| المبدأ | كيف يعمل TBoat |
|---|---|
| **Zero-LLM-Server وBYOS** | كل موجه LLM وتعديل ملف وفارق Git وأمر طرفية ومعاينة متصفح يُنفّذ **حصراً على جهاز المطور نفسه** باستخدام اشتراكه المحلي في أدوات CLI. لا يخزّن خادم TBoat **أي مفاتيح API للنماذج اللغوية** ولا يستلم مستودع شيفرتك المصدرية أبداً. |
| **تطبيق سطح مكتب مقاوم لانقطاع الاتصال** | إذا تعطل الخادم أو انقطع اتصال حاسوبك بالإنترنت، ينتقل TBoat Desktop بسلاسة إلى الوضع المحلي — مستبعداً نقاط نهاية MCP المؤسسية غير المتاحة دون تسجيل خروجك أو مسح مساحات العمل المحلية، ثم يعيد الاتصال تلقائياً. |
| **توافق مبني على القدرات (Capability-Driven)** | يمكن لعملاء سطح المكتب التحديث بحرية دائماً مع تفعيل الميزات المعتمدة على الخادم ديناميكياً عبر قدرات `/api/v1/server-info`، مما يتيح للخوادم ذاتية الاستضافة الأقدم الاستفادة الفورية من تحسينات العميل. |
| **تحديثات دون أي تتبع (Zero-Telemetry)** | فحص التحديثات الثابت الاختياري عبر `GET https://updates.tboat.work/manifest.json` لا يرسل أي بيانات قياس أو تتبع. يمكنك تعطيل فحص التحديثات من **الإعدادات ← النظام** أو تعيين `TBOAT_UPDATE_CHECK_ENABLED=false` في الشبكات المعزولة (air-gapped)، وتعيين `TBOAT_CLOUD_BASE_DOMAIN=""` لبناء نسخ white-label. |

---

## طريقتان لتشغيل TBoat

يعتمد الخياران على المحرك مفتوح المصدر نفسه تماماً ويتصلان بتطبيق **TBoat Desktop** نفسه:

| نموذج النشر | الأنسب لـ | نقطة البداية |
|---|---|---|
| **TBoat Hosted Cloud** | الفرق التي تريد مساحة عمل HTTPS فورية (`https://<company>.tboat.work`) دون أعباء تشغيلية | أنشئ فريقاً عبر **[console.tboat.work](https://console.tboat.work)** · تعرّف على المزيد في **[www.tboat.work](https://www.tboat.work)** |
| **الاستضافة الذاتية مفتوحة المصدر (Docker)** | المؤسسات والمطورون المستقلون الراغبون بالاستضافة داخل VPC أو NAS أو شبكة داخلية خاصة | اسحب الصورة `ghcr.io/cnny/tboat-server:latest` أو انشر باستخدام [`compose.selfhosted.yml`](./compose.selfhosted.yml) |

---

## تثبيت تطبيق سطح المكتب

نزّل أحدث مُثبّت جاهز لتطبيق **TBoat Desktop** لأنظمة macOS أو Windows أو Linux من **[GitHub Releases](https://github.com/cnny/tboat/releases/latest)** (ومتاح أيضاً عبر **[www.tboat.work](https://www.tboat.work)**):

| المنصة | حزمة التثبيت | خطوات التثبيت |
|---|---|---|
| **macOS (Apple Silicon `arm64`)** | `TBoat-<version>-mac-arm64.dmg` (أو `.zip`) | افتح ملف `.dmg` واسحب **TBoat.app** إلى مجلد **Applications** ثم شغّله.<br>*(ملاحظة: ما دامت الإصدارات غير موقّعة، إذا عرض macOS Gatekeeper تحذيراً عند التشغيل الأول فنفّذ الأمر `xattr -cr /Applications/TBoat.app` أو انقر بزر الفأرة الأيمن ← فتح لمرة واحدة.)* |
| **Windows (`x64`)** | `TBoat-<version>-win-x64.exe` | شغّل مُثبّت NSIS واتبع معالج الإعداد. |
| **Linux (`x64`)** | `TBoat-<version>-x86_64.AppImage` *(الإصدار v0.1.1: `*-linux-x86_64.AppImage`)* | نفّذ الأمر `chmod +x TBoat-*.AppImage && ./TBoat-*.AppImage`. |

### ربط TBoat Desktop بعد التشغيل

افتح **TBoat Desktop** ← انقر على **Connect Workspace** واختر إحدى علامتي التبويب المدمجتين:
1. **TBoat Cloud (`*.tboat.work`)**:
   - لديك مساحة عمل سحابية بالفعل؟ أدخل **Company Code** القصير الخاص بك (مثلاً `acme` → `https://acme.tboat.work`) وسجّل الدخول.
   - فريق جديد؟ انقر على **Create Cloud Workspace** لفتح **[console.tboat.work](https://console.tboat.work)**؛ وبعد اكتمال التجهيز، انقر على **Open in TBoat Desktop** (`tboat://connect?...`) للعودة مباشرة إلى التطبيق مع تعبئة مساحة العمل وبريد المالك مسبقاً.
2. **Self-Hosted**:
   - أدخل عنوان URL لخادمك المستضاف ذاتياً (مثلاً `https://tboat.your-company.com` أو `http://10.0.0.5:3100`)، ثم سجّل الدخول، أو أنشئ حساباً (وفق سياسة الموافقة أو الدعوة لدى المشرف)، أو هيّئ حساب المشرف الأول.

<details>
<summary><strong>التحقق من بصمات التحقق للإصدار (اختياري)</strong></summary>

يأتي كل إصدار مرفقاً بملف `SHA256SUMS.txt`:

<div dir="ltr">

```bash
# macOS
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
```

</div>

</details>

---

<a id="self-hosted-deployment-guide"></a>

## دليل النشر الذاتي (Self-Hosted)

انشر مستوى التحكم الكامل من TBoat لشركة واحدة (`@tboat/server` + واجهة Admin SPA الجاهزة + PostgreSQL 17 مع `pgvector` + Redis 7) خلال دقائق.

### المتطلبات المسبقة
- خادم Linux أو macOS مثبّت عليه **Docker Engine 24+** و**Docker Compose v2**
- الحد الأدنى للموارد: **2 vCPU / 4 GiB RAM / 20+ GiB SSD** (لا حاجة إلى GPU — بنية Zero-LLM-Server)

### الخطوة 1 — استنساخ المستودع وتهيئة ملف البيئة

<div dir="ltr">

```bash
git clone https://github.com/cnny/tboat.git
cd tboat
cp .env.selfhosted.example .env.selfhosted
```

</div>

عدّل الملف `.env.selfhosted` واستبدل جميع الأسرار الافتراضية:

<div dir="ltr">

```bash
# Generate strong random secrets (use URL-safe hex for DB/Redis passwords)
openssl rand -hex 32   # -> COOKIE_SECRET (>= 32 chars required in production)
openssl rand -hex 16   # -> POSTGRES_PASSWORD
openssl rand -hex 16   # -> REDIS_PASSWORD
```

</div>

الإعدادات الأساسية في `.env.selfhosted`:
- `PUBLIC_SERVER_URL`: عنوان URL الخارجي الذي سيصل إليه المستخدمون وتطبيقات سطح المكتب (مثلاً `https://tboat.your-company.com`؛ كما تُدعم الوكلاء العكسيون بمسار فرعي مثل `https://intranet.corp.com/tboat`).
- `TRUST_PROXY`: اضبطه على `1` عند التشغيل خلف Nginx أو Caddy أو Traefik على المضيف نفسه (لا تضبطه أبداً على `true` غير مقيد على الإنترنت العام).
- `TBOAT_BIND_HOST`: اضبطه على `127.0.0.1` عند إنهاء TLS عبر وكيل عكسي على الجهاز نفسه، أو `0.0.0.0` للوصول المباشر عبر الشبكة المحلية (LAN).
- `TBOAT_UPDATE_CHECK_ENABLED`: اضبطه على `false` في الشبكات الداخلية المعزولة (air-gapped).

### الخطوة 2 — تشغيل الحزمة

**الخيار أ — البناء والتشغيل عبر `compose.selfhosted.yml` (موصى به):**

<div dir="ltr">

```bash
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

</div>

**الخيار ب — استخدام صورة GHCR الجاهزة متعددة المعماريات (`linux/amd64` و`linux/arm64`):**

<div dir="ltr">

```bash
# Override the image in .env.selfhosted or pull directly:
docker pull ghcr.io/cnny/tboat-server:latest
TBOAT_SERVER_IMAGE=ghcr.io/cnny/tboat-server:latest \
  docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --no-build
```

</div>

### الخطوة 3 — إكمال تهيئة المشرف الأول

1. افحص سجلات بدء التشغيل لاستخراج رمز **`setupToken` صالح لمرة واحدة لمدة 24 ساعة** (محمي ضد الاستحواذ المتزامن):

   <div dir="ltr">

   ```bash
   docker compose -f compose.selfhosted.yml logs -f tboat-server
   ```

   </div>

2. افتح `${PUBLIC_SERVER_URL}/admin/#/setup` في المتصفح، وأدخل `setupToken` واسم الشركة وحساب المشرف المالك الأول (Owner).
   - إذا انتهت صلاحية الرمز قبل إتمام الإعداد، ولّد رمزاً جديداً:

     <div dir="ltr">

     ```bash
     docker compose -f compose.selfhosted.yml exec tboat-server node apps/server/dist/cli/reset-setup-token.js
     ```

     </div>

   - للتجهيز الآلي دون واجهة (headless) على قاعدة بيانات جديدة، يمكنك بدلاً من ذلك تعيين `TBOAT_INITIAL_ADMIN_EMAIL` و`TBOAT_INITIAL_ADMIN_PASSWORD` في `.env.selfhosted`.
3. تحقّق من سلامة الخدمة:

   <div dir="ltr">

   ```bash
   curl -fsS http://127.0.0.1:3100/api/v1/health
   ```

   </div>

<details>
<summary><strong>الخطوة 4 — الوكيل العكسي وHTTPS (مثال Caddy / Nginx)</strong></summary>

تأكّد من تعطيل التخزين المؤقت للاستجابة (response buffering) لضمان البث الفوري لكل من SSE (`/api/v1/sessions/:id/stream`) وStreamable HTTP (`/mcp`):

<div dir="ltr">

```caddyfile
tboat.your-company.com {
  reverse_proxy 127.0.0.1:3100 {
    flush_interval -1
  }
}
```

</div>

</details>

<details>
<summary><strong>الخطوة 5 — الترقية والنسخ الاحتياطي لعمليات النشر الذاتي</strong></summary>

تُنفَّذ ترحيلات مخطط قاعدة البيانات بشكل متكافئ عند التشغيل (`ensureSchema`)، مما يدعم الترقية المباشرة عبر الإصدارات الفرعية:

<div dir="ltr">

```bash
# 1. Always back up PostgreSQL before upgrading
docker exec tboat-selfhosted-postgres pg_dump -U tboat -d tboat -Fc > tboat_backup_$(date +%F).dump

# 2. Pull latest release & restart
git pull origin main
docker compose -f compose.selfhosted.yml --env-file .env.selfhosted up -d --build
```

</div>

</details>

---

## نظرة عامة على البنية المعمارية

</div>

<div dir="ltr">

```mermaid
flowchart LR
  subgraph LocalA["Developer A Machine (Single-Owner Personal Node)"]
    DesktopA["TBoat Desktop Workbench"]
    ConnA["Embedded Connector + Local CLI (Codex / Claude / agy / ...)"]
    RepoA["Local Git Repo + Worktrees"]
    DesktopA <--> ConnA
    ConnA <--> RepoA
  end

  subgraph LocalB["Developer B Machine (Single-Owner Personal Node)"]
    DesktopB["TBoat Desktop Workbench"]
    ConnB["Embedded Connector + Local CLI"]
    RepoB["Local Git Repo + Worktrees"]
    DesktopB <--> ConnB
    ConnB <--> RepoB
  end

  subgraph Server["TBoat Control Plane (Zero-LLM-Server)"]
    API["Fastify 5 REST + SSE + WebSocket + Admin SPA"]
    MCP["Streamable HTTP /mcp (Progressive Disclosure)"]
    Search["Deterministic 384d Hybrid Search + Secret Scanner"]
    PG[("PostgreSQL 17 + pgvector")]
    Redis[("Redis 7 (Pub/Sub + Presence)")]
    API <--> PG
    API <--> Redis
    MCP <--> PG
    MCP <--> Search
  end

  DesktopA <-->|"REST / SSE / WS (Own Account Only)"| API
  ConnA <-->|"Scoped MCP Token"| MCP
  DesktopB <-->|"REST / SSE / WS (Own Account Only)"| API
  ConnB <-->|"Scoped MCP Token"| MCP
```

</div>

<div dir="rtl">

---

## البدء السريع للتطوير المحلي

### المتطلبات المسبقة
- Node.js `>= 22`
- Docker (لتشغيل PostgreSQL 17 وRedis 7 محلياً عبر `compose.yml`)
- أداة CLI محلية واحدة على الأقل للبرمجة مثبّتة ومسجَّل الدخول بها (مثل `codex` أو `claude` أو `agy`)

<div dir="ltr">

```bash
# 1. Start backing databases & build all workspaces
cp .env.example .env
npm run db:up
npm install
npm run build

# 2. Terminal 1 — Start control plane (http://localhost:3100, Admin at /admin/)
npm run dev:server

# 3. Terminal 2 — Start Electron Desktop workbench
npm run start:desktop
```

</div>

<details>
<summary><strong>اختياري: موصل CLI مستقل دون واجهة / عن بُعد وأوامر التحقق</strong></summary>

#### موصل CLI مستقل دون واجهة / عن بُعد

<div dir="ltr">

```bash
npm run connector -- register --server http://localhost:3100 --code <CODE> --name "dev-box" --workspace /path/to/repo
npm run connector -- start
npm run connector -- status
```

</div>

#### أوامر التحقق

<div dir="ltr">

```bash
npm run check:oss
npm run typecheck
npm run build
npm run test --workspace=@tboat/protocol
npm test
```

</div>

</details>

---

## بنية المستودع الموحد (Monorepo) ونموذج Open-Core

يعتمد TBoat بنية **Open-Core أحادية الاتجاه بمستودعين** بشكل صارم:
- **هذا المستودع العام مفتوح المصدر (`cnny/tboat`)**: خادم شركة واحدة مفتوح المصدر بالكامل (`@tboat/server`)، وتطبيق سطح المكتب (`@tboat/desktop`)، ولوحة الإدارة Admin SPA (`@tboat/admin`)، وموصل سطر الأوامر (`@tboat/connector`)، والبروتوكول (`@tboat/protocol`)، ونظام التصميم (`@tboat/design-system`).
- **غلاف سحابي خاص منفصل (`tboat-cloud`)**: يستهلك `@tboat/server` و`@tboat/protocol` في اتجاه المصب (downstream) فقط عبر خطافات توسعة Open-Core محايدة (`TenantResolver`, `QuotaGuard`, `PublicBaseUrlResolver`, `CookieScopeResolver`, `OriginPolicy`, `TenantDbRunner`) لتشغيل السحابة متعددة المستأجرين المستضافة على [www.tboat.work](https://www.tboat.work).

| الدليل | الحزمة | الرخصة (SPDX) | المسؤولية |
|---|---|---|---|
| `packages/protocol` | `@tboat/protocol` | **Apache-2.0** | مخططات Zod، وتوحيد عناوين URL، وتقييد الميزات حسب القدرات، وبيان التحديثات، وآلة حالات سير العمل |
| `packages/design-system` | `@tboat/design-system` | **Apache-2.0** | رموز التصميم، والسمات، والخطوط، والأسطح، والأيقونات |
| `apps/connector` | `@tboat/connector` | **Apache-2.0** | خدمة خلفية محلية للعقدة الشخصية وأداة CLI للربط بين وكلاء البرمجة المحليين وMCP |
| `apps/server` | `@tboat/server` | **AGPL-3.0-only** | مستوى التحكم Zero-LLM-Server، وواجهات REST/WS/SSE، وبوابة `/mcp`، وتصديرات مكتبة Open-Core |
| `apps/admin` | `@tboat/admin` | **AGPL-3.0-only** | حوكمة الفريق، والموافقة على الأعضاء والدعوات، ومراجعة المهارات ولوحة Admin SPA للاستخدام (`/admin/`) |
| `apps/desktop` | `@tboat/desktop` | **AGPL-3.0-only** | بيئة عمل Electron متعددة المنصات بمرونة في العمل دون اتصال وموصل مدمج |

---

## المجتمع والحوكمة والترخيص

- **الموقع الرسمي**: [https://www.tboat.work](https://www.tboat.work)
- **وحدة تحكم السحابة المستضافة**: [https://console.tboat.work](https://console.tboat.work)
- **إصدارات GitHub**: [https://github.com/cnny/tboat/releases](https://github.com/cnny/tboat/releases)
- **المساهمة**: [CONTRIBUTING.md](./CONTRIBUTING.md) · **اتفاقية CLA**: [CLA.md](./CLA.md)
- **سياسة الأمان**: [SECURITY.md](./SECURITY.md) (`security@tboat.work`)
- **مدونة قواعد السلوك**: [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) · **سجل التغييرات**: [CHANGELOG.md](./CHANGELOG.md)
- **التراخيص**: [LICENSE](./LICENSE) · [LICENSE-AGPL-3.0](./LICENSE-AGPL-3.0) · [LICENSE-APACHE](./LICENSE-APACHE)

الاستضافة الذاتية لـ TBoat للأفراد والفرق والمؤسسات مجانية بموجب هذه التراخيص مفتوحة المصدر. إذا قمت بتعديل مكونات مرخّصة تحت `AGPL-3.0-only` وأتحتها عبر الشبكة، فيجب عليك توفير الشيفرة المصدرية المقابلة بموجب رخصة `AGPL-3.0-only`.

</div>
