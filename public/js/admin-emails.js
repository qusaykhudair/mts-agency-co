/* Admin Bulk Email Center & Email Template Customizer (/seller/emails) behaviours. */
(function () {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const on = (el, ev, fn) => el && el.addEventListener(ev, fn);

  const EMAIL_RE = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/;
  function isValidEmail(s) {
    const v = String(s || '').trim();
    if (!v || v.length > 254 || v.includes('..') || v.startsWith('.') || v.includes('.@') || v.includes('@.')) return false;
    const at = v.indexOf('@');
    if (at < 1 || at > 64) return false;
    return EMAIL_RE.test(v);
  }

  function parseManualEmails(raw) {
    const input = String(raw || '').replace(/\r\n?/g, '\n').trim();
    if (!input) return { valid: [], invalid: [], duplicates: 0 };
    const tokens = input
      .split(/[\n,;]+/)
      .flatMap((chunk) => {
        const c = chunk.trim();
        if (!c) return [];
        if (/<[^>]+>/.test(c) && (c.match(/@/g) || []).length === 1) return [c];
        return c.split(/\s+/).filter(Boolean);
      });
    const seen = new Set();
    const valid = [];
    const invalid = [];
    let duplicates = 0;
    for (const token of tokens) {
      let address = token.trim().replace(/^["']+|["']+$/g, '');
      const angled = /<([^<>]+)>\s*$/.exec(address);
      if (angled) address = angled[1].trim();
      const lower = address.toLowerCase();
      if (!isValidEmail(lower)) {
        invalid.push(token.slice(0, 80));
        continue;
      }
      if (seen.has(lower)) {
        duplicates++;
        continue;
      }
      seen.add(lower);
      valid.push(lower);
    }
    return { valid, invalid, duplicates };
  }

  /* =================================================================
     1. Bulk / Direct Email Composer (#bulkEmailForm)
     ================================================================= */
  const form = $('#bulkEmailForm');
  if (form) {
    const senderSel = $('#sender_mode');
    const senderDesc = $('#senderDesc');
    on(senderSel, 'change', () => {
      const opt = senderSel.options[senderSel.selectedIndex];
      if (senderDesc && opt) senderDesc.textContent = opt.dataset.desc || '';
    });

    const searchInput = $('#userFilterSearch');
    const roleFilter = $('#userFilterRole');
    const includeBlocked = $('#include_blocked');
    const rows = $$('[data-user-row]');
    const checkboxes = $$('[data-user-checkbox]');
    const manualTextarea = $('#manual_emails');
    const manualBadge = $('#manualValidationBadge');
    const manualInvalidBox = $('#manualInvalidList');
    const manualInvalidText = $('#manualInvalidText');
    const totalBadge = $('#totalRecipientsBadge');

    function filterRows() {
      const q = (searchInput ? searchInput.value : '').trim().toLowerCase();
      const role = roleFilter ? roleFilter.value : '';
      rows.forEach((row) => {
        const matchRole = !role || row.dataset.role === role;
        const matchSearch =
          !q ||
          (row.dataset.name && row.dataset.name.includes(q)) ||
          (row.dataset.email && row.dataset.email.includes(q));
        row.style.display = matchRole && matchSearch ? '' : 'none';
      });
    }
    on(searchInput, 'input', filterRows);
    on(roleFilter, 'change', filterRows);

    function updateSummary() {
      const set = new Set();
      const allowBlocked = includeBlocked && includeBlocked.checked;
      checkboxes.forEach((cb) => {
        const row = cb.closest('[data-user-row]');
        if (!cb.checked) return;
        if (row && row.dataset.blocked === '1' && !allowBlocked) return;
        if (cb.dataset.userEmail) set.add(cb.dataset.userEmail);
      });

      const parsed = parseManualEmails(manualTextarea ? manualTextarea.value : '');
      parsed.valid.forEach((em) => set.add(em));

      if (manualBadge) {
        if (!manualTextarea || !manualTextarea.value.trim()) {
          manualBadge.className = 'badge badge-muted';
          manualBadge.textContent = 'لم تدخل إيميلات يدوية';
        } else if (parsed.invalid.length) {
          manualBadge.className = 'badge badge-danger';
          manualBadge.textContent = `${parsed.valid.length} صحيح · ${parsed.invalid.length} غير صالح`;
        } else {
          manualBadge.className = 'badge badge-success';
          manualBadge.textContent = `${parsed.valid.length} بريد يدوي صحيح` + (parsed.duplicates ? ` (${parsed.duplicates} مكرر)` : '');
        }
      }

      if (manualInvalidBox && manualInvalidText) {
        manualInvalidBox.hidden = parsed.invalid.length === 0;
        manualInvalidText.textContent = parsed.invalid.join(' ، ');
      }

      if (totalBadge) {
        const count = set.size;
        totalBadge.textContent = count === 1 ? 'مستلم واحد مختار' : `${count} مستلم مختار`;
        totalBadge.className = count > 0 ? 'badge badge-success' : 'badge badge-brand';
      }
      return { count: set.size, parsed };
    }

    checkboxes.forEach((cb) => on(cb, 'change', updateSummary));
    on(includeBlocked, 'change', updateSummary);
    on(manualTextarea, 'input', updateSummary);

    $$('[data-select-role]').forEach((btn) => {
      on(btn, 'click', () => {
        const targetRole = btn.dataset.selectRole;
        rows.forEach((row) => {
          if (row.dataset.blocked === '1') return;
          const cb = $('[data-user-checkbox]', row);
          if (!cb) return;
          if (targetRole === 'all' || row.dataset.role === targetRole) cb.checked = true;
        });
        const recField = $('[data-field="recipients"]');
        recField && recField.classList.remove('has-error');
        updateSummary();
      });
    });

    on($('[data-clear-users]'), 'click', () => {
      checkboxes.forEach((cb) => {
        cb.checked = false;
      });
      updateSummary();
    });

    on(form, 'submit', (e) => {
      const { count, parsed } = updateSummary();
      if (parsed.invalid.length) {
        e.preventDefault();
        const field = manualTextarea ? manualTextarea.closest('.field') : null;
        if (field) {
          field.classList.add('has-error');
          const box = field.querySelector('.field-error');
          if (box) box.textContent = `صحح الإيميلات غير الصالحة أولا: ${parsed.invalid.slice(0, 3).join('، ')}`;
          field.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        window.toast && window.toast('يوجد عناوين بريد إلكتروني غير صالحة في القائمة اليدوية', 'error');
        return;
      }
      if (count === 0) {
        e.preventDefault();
        const recField = $('[data-field="recipients"]');
        if (recField) {
          recField.classList.add('has-error');
          const box = recField.querySelector('.field-error');
          if (box) box.textContent = 'اختر مستلما واحدا على الأقل من المنصة أو أضف بريدا يدويا';
          recField.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        window.toast && window.toast('اختر مستلما واحدا على الأقل للإرسال', 'error');
      }
    });

    const previewBtn = $('#previewEmailBtn');
    const previewCard = $('#previewCard');
    const previewMount = $('#previewMount');
    const closePreviewBtn = $('#closePreviewBtn');

    on(previewBtn, 'click', async () => {
      previewBtn.classList.add('is-loading');
      try {
        const data = new URLSearchParams(new FormData(form));
        const res = await fetch('/seller/emails/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'fetch', Accept: 'application/json' },
          body: data.toString(),
        });
        const json = await res.json();
        if (!json.ok) {
          window.toast && window.toast(json.message || 'تعذر إنشاء المعاينة', 'error');
          return;
        }
        if (previewMount && previewCard) {
          previewMount.innerHTML = json.previewHtml || '';
          previewCard.hidden = false;
          previewCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      } catch {
        window.toast && window.toast('تعذر الاتصال بالخادم للمعاينة', 'error');
      } finally {
        previewBtn.classList.remove('is-loading');
      }
    });

    on(closePreviewBtn, 'click', () => {
      if (previewCard) previewCard.hidden = true;
    });

    updateSummary();
  }

  /* =================================================================
     2. Email Template Customizer (#emailTemplateForm)
     ================================================================= */
  const tplForm = $('#emailTemplateForm');
  if (tplForm) {
    const previewMount = $('#templatePreviewMount');
    const refreshBtn = $('#refreshTemplatePreview');
    const kindBtns = $$('[data-tpl-kind]');
    const viewportBtns = $$('[data-preview-viewport]');
    let currentKind = 'custom';
    let debounceTimer = null;

    viewportBtns.forEach((btn) => {
      on(btn, 'click', () => {
        const mode = btn.dataset.previewViewport;
        viewportBtns.forEach((b) => b.classList.toggle('is-active', b === btn));
        if (previewMount) previewMount.classList.toggle('is-mobile', mode === 'mobile');
      });
    });

    // Sync color pickers <-> hex inputs
    $$('[data-color-picker]', tplForm).forEach((picker) => {
      const target = $('#' + picker.dataset.colorPicker, tplForm);
      on(picker, 'input', () => {
        if (target) target.value = picker.value.toLowerCase();
        schedulePreview();
      });
      on(target, 'input', () => {
        if (/^#[0-9a-f]{6}$/i.test(target.value)) picker.value = target.value;
        schedulePreview();
      });
    });

    // Platform palette quick presets
    $$('[data-theme-preset]', tplForm).forEach((btn) => {
      on(btn, 'click', () => {
        const pInput = $('#email_primary_color', tplForm);
        const hInput = $('#email_header_bg', tplForm);
        const pPicker = $('[data-color-picker="email_primary_color"]', tplForm);
        const hPicker = $('[data-color-picker="email_header_bg"]', tplForm);
        if (pInput) pInput.value = btn.dataset.primary;
        if (pPicker) pPicker.value = btn.dataset.primary;
        if (hInput) hInput.value = btn.dataset.header;
        if (hPicker) hPicker.value = btn.dataset.header;
        loadTemplatePreview();
      });
    });

    async function loadTemplatePreview() {
      if (!previewMount) return;
      if (refreshBtn) refreshBtn.classList.add('is-loading');
      try {
        const data = new URLSearchParams(new FormData(tplForm));
        data.set('preview_kind', currentKind);
        const res = await fetch('/seller/emails/template/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'fetch', Accept: 'application/json' },
          body: data.toString(),
        });
        const json = await res.json();
        if (json.ok && json.previewHtml) {
          previewMount.innerHTML = json.previewHtml;
        }
      } catch {
        /* ignore transient preview errors while typing */
      } finally {
        if (refreshBtn) refreshBtn.classList.remove('is-loading');
      }
    }

    function schedulePreview() {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(loadTemplatePreview, 320);
    }

    kindBtns.forEach((btn) => {
      on(btn, 'click', () => {
        currentKind = btn.dataset.tplKind;
        kindBtns.forEach((b) => b.classList.toggle('is-active', b === btn));
        loadTemplatePreview();
      });
    });

    $$('input, textarea, select', tplForm).forEach((el) => {
      on(el, 'change', schedulePreview);
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') on(el, 'input', schedulePreview);
    });

    on(refreshBtn, 'click', loadTemplatePreview);
    loadTemplatePreview();
  }
})();
