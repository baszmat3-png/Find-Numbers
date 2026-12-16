/* تصنيف جهات الاتصال تلقائيًا من نص المنصب: المحافظة + القطاع. يعمل في الصفحة العامة ولوحة التحكم. */
(function (root) {
  'use strict';

  function norm(s) {
    return String(s == null ? '' : s).toLowerCase()
      .replace(/[ً-ٰٟـ]/g, '')
      .replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
      .replace(/[٠-٩]/g, function (d) { return d.charCodeAt(0) - 1632; });
  }

  // المحافظات العراقية: الاسم المعروض + كلمات تدل عليها (بعد التطبيع)
  var GOVS = [
    ['بغداد', ['بغداد', 'الكرخ', 'الرصافه']],
    ['البصرة', ['بصره', 'البصره']],
    ['نينوى', ['نينوي', 'موصل', 'الموصل']],
    ['أربيل', ['اربيل']],
    ['السليمانية', ['سليمانيه', 'السليمانيه']],
    ['دهوك', ['دهوك']],
    ['كركوك', ['كركوك']],
    ['النجف', ['نجف', 'النجف']],
    ['كربلاء', ['كربلاء', 'كربلا']],
    ['بابل', ['بابل', 'الحله']],
    ['الأنبار', ['انبار', 'الانبار', 'رمادي', 'الرمادي']],
    ['ديالى', ['ديالي', 'بعقوبه']],
    ['صلاح الدين', ['صلاح الدين', 'تكريت']],
    ['واسط', ['واسط', 'الكوت']],
    ['ذي قار', ['ذي قار', 'ذيقار', 'ناصريه', 'الناصريه']],
    ['ميسان', ['ميسان', 'العماره']],
    ['المثنى', ['مثني', 'المثني', 'سماوه', 'السماوه']],
    ['القادسية', ['قادسيه', 'القادسيه', 'ديوانيه', 'الديوانيه']]
  ];

  // القطاعات: الأولوية للأعلى؛ أول تطابق يحسم. المفاتيح بعد التطبيع.
  var SECTORS = [
    ['نقابات ومنظمات', ['نقابه', 'جمعيه', 'منظمه', 'اتحاد', 'رابطه']],
    ['قضاء وقانون', ['قاضي', 'قضاء', 'محكمه', 'محامي', 'محاميه', 'قانون', 'مدعي عام', 'ادعاء']],
    ['صحة', ['طبيب', 'طبيبه', 'اطباء', 'دكتور', 'صيدل', 'مستشفي', 'صحه', 'ممرض', 'تمريض', 'اسنان', 'مختبر', 'بيطري']],
    ['تعليم', ['مدرس', 'تدريسي', 'استاذ', 'جامعه', 'معلم', 'معلمه', 'مدرسه', 'كليه', 'تربيه', 'تعليم', 'معهد', 'طالب', 'طالبه', 'باحث']],
    ['أمن وعسكري', ['ضابط', 'شرطه', 'جيش', 'عميد', 'لواء', 'عقيد', 'رائد', 'نقيب', 'مقدم', 'ملازم', 'امن', 'حشد', 'عسكري', 'مفوض', 'دفاع']],
    ['هندسة وتقنية', ['مهندس', 'هندسه', 'مبرمج', 'برمج', 'تقني', 'تقنيه', 'حاسوب', 'معلوماتيه', 'اتصالات', 'كهرباء']],
    ['مالية واقتصاد', ['محاسب', 'ماليه', 'مصرف', 'بنك', 'اقتصاد', 'مراقب', 'تدقيق', 'ضريب', 'تجار', 'تاجر']],
    ['إدارة وقيادة', ['مدير', 'مديره', 'رئيس', 'وزير', 'وكيل', 'مسوول', 'مسؤول', 'محافظ', 'نائب', 'سفير', 'قائم مقام', 'مستشار', 'سكرتير', 'معاون', 'مشرف']],
    ['عاطل / غير معيّن', ['عاطل', 'غير متعين', 'غير معين', 'لايوجد', 'لا يوجد', 'بلا عمل', 'بدون عمل']]
  ];
  var OTHER = 'أخرى';
  var NO_GOV = 'غير محدد';

  function has(text, keys) {
    for (var i = 0; i < keys.length; i++) if (text.indexOf(keys[i]) > -1) return true;
    return false;
  }

  var cache = Object.create(null);

  // يرجع { gov, sector } لنص المنصب (نتيجة مخزّنة لتسريع القوائم الكبيرة)
  function classify(role) {
    var key = String(role == null ? '' : role);
    var hit = cache[key];
    if (hit) return hit;
    var t = norm(key), gov = NO_GOV, sector = OTHER, i;
    for (i = 0; i < GOVS.length; i++) if (has(t, GOVS[i][1])) { gov = GOVS[i][0]; break; }
    for (i = 0; i < SECTORS.length; i++) if (has(t, SECTORS[i][1])) { sector = SECTORS[i][0]; break; }
    hit = cache[key] = { gov: gov, sector: sector };
    return hit;
  }

  // يحسب أعداد كل تصنيف في قائمة (للقوائم المنسدلة): { gov: {اسم: عدد}, sector: {...} }
  function facets(list) {
    var g = {}, s = {};
    list.forEach(function (c) {
      var k = classify(c.role);
      g[k.gov] = (g[k.gov] || 0) + 1;
      s[k.sector] = (s[k.sector] || 0) + 1;
    });
    return { gov: g, sector: s };
  }

  // يملأ <select> بخيارات مرتبة حسب العدد مع بقاء الاختيار الحالي إن وُجد
  function fillSelect(sel, counts, allLabel, last) {
    var cur = sel.value, names = Object.keys(counts).sort(function (a, b) {
      if (last && a === last) return 1;
      if (last && b === last) return -1;
      return counts[b] - counts[a];
    });
    sel.textContent = '';
    var o = document.createElement('option'); o.value = ''; o.textContent = allLabel; sel.appendChild(o);
    names.forEach(function (n) {
      var op = document.createElement('option'); op.value = n; op.textContent = n + ' (' + counts[n] + ')'; sel.appendChild(op);
    });
    sel.value = names.indexOf(cur) > -1 ? cur : '';
  }

  root.Classify = { classify: classify, facets: facets, fillSelect: fillSelect, NO_GOV: NO_GOV, OTHER: OTHER };
})(window);
