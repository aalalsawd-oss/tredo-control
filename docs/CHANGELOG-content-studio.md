# سجل التعديلات — فرع feature/content-studio

## المنجز
1. **إصلاح اقتراح الكابشن بالذكاء الاصطناعي** (content-manager.html): الرد كان يُحلَّل بتعبير نمطي مكتوب بشكل خاطئ (backslash مزدوج) فيفشل دائماً برسالة "الاقتراح لم يصل بصيغة صحيحة". تم التصحيح واختباره بمتصفح فعلي.
2. **حماية مسار النشر في Worker**: `POST /v1/studio/posts/:id/published` صار يقبل فقط المنشورات الموافق عليها (scheduled / ready_to_publish). قبل كان يمكن تعليم منشور غير موافق عليه كمنشور.
3. **اختبارات** (`tests/worker-guards.test.mjs`، تشتغل بـ `node --test tests/`) وأضيفت لخطوة CI. تأكدت أن اختبارين يفشلان بدون الإصلاح وينجحان معه.
4. **تحسين العرض**: الصفحات المضمّنة (استوديو المحتوى + مركز التواصل) تضبط ارتفاعها تلقائياً بدل 1900/1500px الثابتة (رسائل postMessage بنفس الأصل فقط).
5. **تقوية الأمان**: ids داخل innerHTML تمر عبر `esc()`؛ وتاريخ غير صالح يظهر "بدون موعد" بدل Invalid Date.

6. **إصلاح CORS:** الـ Worker كان يسمح بـ GET/POST/OPTIONS فقط، فتعديل المنشور (PATCH) وحذفه (DELETE) من المتصفح كان يُحجب بالـ preflight. أضفت PATCH وDELETE مع اختبار.

7. **إصلاح الاتصال عبر Cloudflare Access:** Access يرفض طلبات CORS preflight، فكل طلب JSON أو PATCH/DELETE من استوديو المحتوى كان يفشل بـ Failed to fetch. الاستوديو صار يرسل طلبات بسيطة فقط (GET بدون ترويسات، وPOST بنوع text/plain)، وأضيفت مسارات `POST /v1/studio/posts/:id/edit` و`/delete` بديلة عن PATCH/DELETE.

8. **حذف حسابات النشر فعلياً:** كان الحذف محلياً فقط والحساب يرجع بعد المزامنة. أضيف `POST /v1/studio/accounts/:id/delete` (يرفض الحذف إذا الحساب عليه منشورات) والواجهة صارت تستدعيه.
9. **وثيقة تخطيط ربط Telegram:** `docs/telegram-connection-plan.md` (تخطيط فقط، غير مفعّل).

## لم يتغير (حسب طلبك)
- لا ربط فعلي لحسابات التواصل، لا نشر ولا مراسلات تلقائية.
- لا دمج لـ PR #2 ولا نشر على الإنتاج. لا migrations جديدة.

## المتبقي (مقترح، بانتظار موافقتك)
- توحيد إعدادات gateway/model بين index.html وcontent-manager.html (حالياً مكرّرة بـ localStorage).
- مراجعة CORS مع `Content-Type: text/plain` في طلب /v1/messages.
- مزامنة worker الفرع الرئيسي مع الـ Worker المنشور فعلياً.
- ربط TikTok/Instagram/Telegram الفعلي (OAuth) — يحتاج موافقتك الصريحة.
- قراءة ملاحظات PR #2 (صفحة GitHub حجبها rate limit).
