# النشر على السيرفر الخاص (بدل Railway)

**كيف يعمل:** الموقع نفسه (Node + SQLite) يعمل على السيرفر الخاص خلف nginx، ودومين فيرسل `mts-agency-co.vercel.app` يمرّر كل الطلبات إليه (إعادة كتابة وليست تحويلًا، فيبقى الرابط في المتصفح كما هو). لا يقبل السيرفر إلا الطلبات التي تحمل الهيدر السري `x-origin-secret` الذي يضيفه فيرسل.

```
الزائر ─▶ mts-agency-co.vercel.app (فيرسل) ─▶ https://mts.72-60-125-51.sslip.io (nginx) ─▶ Node على 127.0.0.1:المنفذ
```

## الملفات
- `vercel.json` (في جذر المشروع): يمرّر الطلبات إلى السيرفر ويضيف الهيدر السري من متغير فيرسل `ORIGIN_SECRET`.
- `deploy/mts-server-setup.sh`: إعداد السيرفر مرة واحدة (قابل للإعادة بأمان).

## التشغيل لأول مرة
1. من جذر المشروع على جهازك (PowerShell):
   ```powershell
   scp deploy/mts-server-setup.sh qusay@72.60.125.51:/tmp/
   scp .env qusay@72.60.125.51:/tmp/mts-agency.env
   ssh -t qusay@72.60.125.51 "sudo bash /tmp/mts-server-setup.sh"
   ```
2. في نهاية السكربت تظهر قيمة `ORIGIN_SECRET`: أضفها في Vercel (Settings ← Environment Variables) ثم ادفع `vercel.json` إلى GitHub.
3. أضف `https://mts-agency-co.vercel.app` إلى **Authorized JavaScript origins** في Google Cloud (لزر الدخول بجوجل).

## بعد ذلك
- كل `git push` إلى `main` ينزل على السيرفر خلال دقيقة، وإن لم يقلع الإصدار الجديد يرجع السيرفر للإصدار السابق تلقائيًا.
- السجلات: `journalctl -u mts-agency -f` ، عمليات النشر: `journalctl -u mts-agency-deploy -n 30`.
- البيانات خارج الريبو: `~/apps/mts-agency/data` (قاعدة البيانات) و`~/apps/mts-agency/uploads`. لا تُحذف عند النشر.
- متغيرات البيئة على السيرفر: `~/apps/mts-agency/app/.env`، وبعد تعديلها: `sudo systemctl restart mts-agency`.

## استعادة قاعدة بيانات من نسخة يومية
```powershell
scp deploy/restore-db.sh data/restore/store-2026-12-04.db.gz qusay@72.60.125.51:/tmp/
ssh -t qusay@72.60.125.51 "sudo bash /tmp/restore-db.sh /tmp/store-2026-12-04.db.gz"
```
يوقف السكربت الموقع، ويحتفظ بالقاعدة الحالية باسم `store.before-restore-…db`، ويضع النسخة، ويشغّل الموقع، وإن لم يقلع يعيد القاعدة السابقة تلقائيًا.
