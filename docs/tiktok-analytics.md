# TikTok analytics (لوحة التحليل)

تبويب **تحليل TikTok** في غرفة التحكم + مسارات Worker جديدة. كل الأرقام من TikTok Display API الرسمي للحسابات المرتبطة فقط.

## للتفعيل (يحتاج موافقة، لم يُنفَّذ بعد)
1. تطبيق migration `worker/migrations/0005_tiktok_analytics.sql` على D1 `tredo-control-data` (إضافي فقط).
2. نشر Worker (index.js + tiktok.js + tiktok-analytics.js).
3. (اختياري) Cron Trigger يومي على Worker حتى تُسجَّل اللقطات تلقائياً؛ الـ `scheduled` handler يزامن كل الحسابات المتصلة.
4. دمج الـ PR ليظهر التبويب على GitHub Pages.

## المسارات (Cloudflare Access + ALLOWED_EMAIL)
- `GET /v1/tiktok/analytics?period=daily|weekly|monthly` — كل الحسابات + المقارنة + الأهداف
- `GET /v1/tiktok/accounts/:id/report?period=` — تقرير حساب واحد
- `POST /v1/tiktok/sync-all`
- `GET|POST /v1/tiktok/goals`, `POST /v1/tiktok/goals/:id/update|delete`
- `GET /v1/tiktok/ai-context` — نص بيانات حقيقية للمساعد

## ما لا تعطيه TikTok API (يُعلَن بالواجهة ولا يُختلق)
- **نصوص التعليقات** وديموغرافيا الجمهور وزمن المشاهدة: غير متاحة في Login Kit/Display API، لذلك لا تحليل مشاعر ولا أسئلة متكررة منها. المتاح: عدد التعليقات لكل فيديو.
- **المتابعون/الإعجابات الكلية/عدد الفيديوهات**: تحتاج صلاحية `user.info.stats` (و`user.info.profile` لاسم المستخدم)، غير مضافة حالياً. تُضاف على التطبيق (Sandbox ثم Production) ثم يعيد كل صاحب حساب الربط.
- **زيارات/أعضاء القناة**: لا مصدر في TikTok → هدف «يدوي».

## الترتيب
نقاط مركّبة: تفاعل 35% + متوسط مشاهدات الفيديو 25% + انتظام النشر 20% + نمو 20% (يُعاد توزيع النمو إذا لا توجد لقطات). لا يعتمد على المشاهدات وحدها.
