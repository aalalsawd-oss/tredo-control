# خطة ربط Telegram (للقراءة فقط) — غير مفعّلة

**الحالة:** وثيقة تخطيط فقط. لا يوجد أي ربط فعلي، ولا يُنفّذ أي شيء من هذه الخطوات قبل موافقة صريحة من مالك المشروع.

## الحدود الثابتة
- قراءة فقط: لا ردود، لا رسائل صادرة، لا نشر تلقائي.
- توكن البوت يُحفظ كـ Cloudflare Worker Secret فقط، ولا يُكتب في المتصفح أو D1 أو الكود.
- تخزين الرسائل في جداول migration 0003 (`social_connections`, `conversation_messages`, `lead_sources`) مع منع التكرار بـ (owner_email, platform, external_message_id).

## الخطوات المقترحة (بعد الموافقة)
1. **إنشاء البوت** من BotFather على Telegram (`/newbot`) وأخذ التوكن. يُضاف للمجموعة أو القناة المطلوبة كعضو يقرأ فقط (Privacy Mode يبقى مفعّلاً إلا إذا لزم غير ذلك).
2. **إضافة Secrets للـ Worker:** `TELEGRAM_BOT_TOKEN` و`TELEGRAM_WEBHOOK_SECRET` (من لوحة Cloudflare أو `wrangler secret put`).
3. **مسار Webhook جديد** `POST /v1/social/telegram/webhook` في الـ Worker:
   - يتحقق من الترويسة `X-Telegram-Bot-Api-Secret-Token` مقابل `TELEGRAM_WEBHOOK_SECRET`.
   - ملاحظة: هذا المسار يجب أن يُستثنى من Cloudflare Access (Bypass) لأن Telegram لا يملك جلسة Access، وتبقى حمايته بالسر أعلاه.
   - يحفظ الرسائل الواردة في `conversation_messages` فقط.
4. **تسجيل الـ Webhook** باستدعاء `setWebhook` مرة واحدة يدوياً بعد الموافقة.
5. **واجهة مركز التواصل:** عرض الرسائل المخزنة وتصنيفها واستخراج العملاء المحتملين، بدون أي زر إرسال.

## ما يلزم من المالك
- إنشاء البوت وتحديد المجموعات/القنوات المسموحة.
- قرار استثناء مسار الـ webhook من Access.
- موافقة صريحة قبل تفعيل أي خطوة.
