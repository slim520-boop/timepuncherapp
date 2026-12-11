/* Share links, copy, CSV download and print for every TimePuncher tool.
   No network calls. Per-tool config is the SHARE map: input params (as
   [name="…"] selectors) and a csv mode. The result getter reads the panel. */
(function () {
  'use strict';

  function timesheetParams(days) {
    const params = ['rate'];
    for (let i = 0; i < days; i++) params.push('s' + i, 'e' + i, 'b' + i);
    return params;
  }

  const SHARE = {
    'work-hours': { params: ['start', 'end', 'break'], csv: 'summary' },
    'weekly-timesheet': { params: timesheetParams(7), csv: 'timesheet' },
    'biweekly-timesheet': { params: timesheetParams(14), csv: 'timesheet' },
    'overtime-pay': { params: ['h', 'r', 'threshold', 'mult'], csv: 'summary' },
    'gross-pay': { params: ['h', 'r'] },
    'break-calculator': { params: ['start', 'm'] },
    'shift-planner': { params: ['start', 'h', 'b'] },
    'time-duration': { params: ['a', 'b'] },
    'time-arithmetic': { params: ['a', 'op', 'h', 'm'] },
    'decimal-hours': { params: ['mode', 'h', 'm'] },
    'time-unit-converter': { params: ['v', 'from', 'to'] },
    'unix-timestamp': { params: ['mode', 'stamp', 'date'] },
    'timezone-converter': { params: ['a', 'from', 'to', 'choice'] },
    'world-clock': { params: ['a', 'b', 'c'] },
    'countdown': { params: ['a', 'z'] },
    'stopwatch': { params: [] },
    'timer': { params: ['m', 's'] },
    'date-difference': { params: ['a', 'b', 'inc'], csv: 'summary' },
    'business-days': { params: ['a', 'b', 'inc'], csv: 'business-days' },
    'age-calculator': { params: ['a', 'b'] }
  };

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }

  function selector(param) {
    return '[name="' + CSS.escape(param) + '"]';
  }

  function specsFor(form, id) {
    const entry = SHARE[id];
    const named = form.querySelectorAll('input[name], select[name]');
    if (!entry || !entry.params) {
      return [...named].map(function (el) { return { param: el.name, selector: selector(el.name) }; });
    }
    const specs = entry.params.map(function (param) { return { param: param, selector: selector(param) }; });
    const have = new Set(entry.params);
    named.forEach(function (el) {
      if (!have.has(el.name)) specs.push({ param: el.name, selector: selector(el.name) });
    });
    return specs;
  }

  function isToolPage(id) {
    let path = location.pathname.replace(/\/index\.html$/, '');
    if (path.length > 1) path = path.replace(/\/+$/, '');
    return path.endsWith('/tools/' + id);
  }

  function realDate(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) return false;
    const year = +match[1], month = +match[2], day = +match[3];
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  }

  function wellFormed(type, value, el) {
    if (type === 'number') {
      if (!/^[+-]?(?:\d+|\d*\.\d+)$/.test(value)) return false;
      const n = Number(value);
      if (!Number.isFinite(n)) return false;
      if (el.min !== '' && n < Number(el.min)) return false;
      if (el.max !== '' && n > Number(el.max)) return false;
      return true;
    }
    if (type === 'time') return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
    if (type === 'date') return realDate(value);
    if (type === 'datetime-local') {
      const match = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.exec(value);
      return !!match && realDate(match[1]);
    }
    return true;
  }

  /* Ignore values the control would reject or coerce into something else. */
  function applyIfValid(el, raw) {
    const value = String(raw).trim();
    if (value.length > 200) return false;
    if (el.tagName === 'SELECT') {
      const ok = [...el.options].some(function (option) { return option.value === value; });
      if (!ok) return false;
      el.value = value;
      return el.value === value;
    }
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (value !== '' && !wellFormed(type, value, el)) return false;
    const previous = el.value;
    el.value = value;
    if (!el.validity.valid) { el.value = previous; return false; }
    if (value === '' || el.value === value) return true;
    if (type === 'number' && Number(el.value) === Number(value)) return true;
    el.value = previous;
    return false;
  }

  function prefill(form, id) {
    if (!form || !isToolPage(id)) return;
    const params = new URLSearchParams(location.search);
    specsFor(form, id).forEach(function (spec) {
      if (!params.has(spec.param)) return;
      const el = form.querySelector(spec.selector);
      if (!el) return;
      applyIfValid(el, params.get(spec.param));
    });
  }

  function fieldLabel(el) {
    const wrap = el.labels && el.labels[0];
    if (wrap) {
      const span = wrap.querySelector('span');
      if (span && span.textContent.trim()) return span.textContent.trim();
    }
    return el.getAttribute('aria-label') || el.name;
  }

  function readInputs(form, specs) {
    const rows = [];
    specs.forEach(function (spec) {
      const el = form.querySelector(spec.selector);
      if (!el) return;
      const text = el.tagName === 'SELECT'
        ? ((el.selectedOptions[0] && el.selectedOptions[0].textContent.trim()) || el.value)
        : el.value;
      rows.push({ param: spec.param, label: fieldLabel(el), value: el.value, text: text });
    });
    return rows;
  }

  function readResult(root) {
    const label = root.querySelector('.result-label');
    const value = root.querySelector('.result-value');
    if (!label || !value) return null;
    const details = [...root.querySelectorAll('.result-body dl div')].map(function (row) {
      return [
        (row.querySelector('dt') && row.querySelector('dt').textContent.trim()) || '',
        (row.querySelector('dd') && row.querySelector('dd').textContent.trim()) || ''
      ];
    });
    return { label: label.textContent.trim(), value: value.textContent.trim(), details: details };
  }

  function plainResult(title, result) {
    const lines = [title, result.label + ': ' + result.value];
    result.details.forEach(function (pair) { lines.push(pair[0] + ': ' + pair[1]); });
    return lines.join('\n');
  }

  function csvCell(value) {
    const text = value == null ? '' : String(value);
    if (/[",\n\r]/.test(text)) return '"' + text.replace(/"/g, '""') + '"';
    return text;
  }

  function toCsv(rows) {
    return rows.map(function (row) { return row.map(csvCell).join(','); }).join('\n');
  }

  function summaryCsv(inputs, result) {
    const headers = inputs.map(function (input) { return input.label; }).concat(
      [result.label],
      result.details.map(function (pair) { return pair[0]; })
    );
    const row = inputs.map(function (input) { return input.text; }).concat(
      [result.value],
      result.details.map(function (pair) { return pair[1]; })
    );
    return toCsv([headers, row]) + '\n';
  }

  function businessCsv(inputs) {
    const byName = {};
    inputs.forEach(function (input) { byName[input.param] = input; });
    const startValue = byName.a.value;
    const endValue = byName.b.value;
    const include = byName.inc.value === '1';
    const engine = globalThis.TM;
    const count = engine.business(startValue, endValue, include);
    const start = engine.date(startValue).getTime();
    const end = engine.date(endValue).getTime();
    const span = Math.round((end - start) / engine.DAY) + (include ? 1 : 0);
    const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const days = [];
    if (span <= 20000) {
      for (let i = 0; i < span; i++) {
        const date = new Date(start + i * engine.DAY);
        const weekday = date.getUTCDay();
        if (weekday > 0 && weekday < 6) days.push([date.toISOString().slice(0, 10), names[weekday]]);
      }
    }
    let text = toCsv([
      ['Start date', 'End date', 'End date handling', 'Business days'],
      [startValue, endValue, byName.inc.text, String(count)]
    ]);
    if (days.length === count) text += '\n' + toCsv([['Date', 'Weekday']].concat(days));
    return text + '\n';
  }

  function download(filename, text) {
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.left = '-9999px';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        area.remove();
        return ok;
      } catch (fallbackErr) {
        return false;
      }
    }
  }

  let toastEl;
  let toastTimer;
  function showToast(message) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'toast';
      toastEl.setAttribute('role', 'status');
      toastEl.setAttribute('aria-live', 'polite');
      toastEl.hidden = true;
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = message;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 2000);
  }

  let sheetEl;
  function ensureSheet() {
    if (!sheetEl) {
      sheetEl = document.createElement('section');
      sheetEl.className = 'print-sheet';
      sheetEl.setAttribute('aria-hidden', 'true');
      document.body.appendChild(sheetEl);
    }
    return sheetEl;
  }

  function definitionList(rows) {
    if (!rows.length) return '';
    return '<dl>' + rows.map(function (row) {
      return '<div><dt>' + esc(row[0]) + '</dt><dd>' + esc(row[1] || '—') + '</dd></div>';
    }).join('') + '</dl>';
  }

  let active = null;
  let printing = false;
  function onBeforePrint() { if (active) active.fill(); }
  function onKeydown(event) {
    if (event.key === 'Escape' && toastEl && !toastEl.hidden) toastEl.hidden = true;
  }
  function ensureGlobals() {
    if (printing) return;
    printing = true;
    window.addEventListener('beforeprint', onBeforePrint);
    document.addEventListener('keydown', onKeydown);
  }

  function button(label, aria, action) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'secondary';
    el.textContent = label;
    el.setAttribute('aria-label', aria);
    el.setAttribute('data-action', action);
    return el;
  }

  function attach(config) {
    ensureGlobals();
    const form = config.form;
    const root = config.root;
    const bar = root.querySelector('[data-share-bar]');
    if (!form || !bar) return { update: function () {}, destroy: function () {} };
    const id = config.id;
    const title = config.title || id;
    const specs = specsFor(form, id);
    const csvKind = (SHARE[id] && SHARE[id].csv) || null;

    function inputs() { return readInputs(form, specs); }

    function shareUrl() {
      const onPage = isToolPage(id);
      const url = onPage
        ? new URL(location.href)
        : new URL((document.body.dataset.root || './') + 'tools/' + id + '/', location.href);
      inputs().forEach(function (input) { url.searchParams.set(input.param, input.value); });
      return url;
    }

    function syncUrl() {
      if (!isToolPage(id)) return;
      const url = shareUrl();
      const next = url.pathname + url.search + url.hash;
      const current = location.pathname + location.search + location.hash;
      if (next === current) return;
      try { history.replaceState(history.state, '', next); } catch (err) { /* keep the page usable */ }
    }

    function fill() {
      const result = readResult(root);
      const date = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
      const fields = inputs();
      const sheet = ensureSheet();
      sheet.innerHTML =
        '<h1>' + esc(title) + '</h1>' +
        '<p class="print-site">timepuncher-app.netlify.app</p>' +
        '<p class="print-date">Date: ' + esc(date) + '</p>' +
        (fields.length ? '<h2>Inputs</h2>' + definitionList(fields.map(function (input) { return [input.label, input.text]; })) : '') +
        '<h2>Result</h2>' +
        (result
          ? '<p class="print-label">' + esc(result.label) + '</p><p class="print-value">' + esc(result.value) + '</p>' + definitionList(result.details)
          : '<p>No result yet.</p>');
    }

    const shareBtn = button('Share', 'Share link to this result', 'share');
    const copyBtn = button('Copy result', 'Copy result as plain text', 'copy');
    const printBtn = button('Print / Save as PDF', 'Print or save as PDF', 'print');
    const status = document.createElement('span');
    status.className = 'sr-only';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    bar.append(shareBtn, copyBtn);
    if (csvKind) bar.append(button('Export CSV', 'Download results as CSV', 'csv'));
    bar.append(printBtn, status);

    function update() { copyBtn.disabled = !readResult(root); }

    shareBtn.addEventListener('click', async function () {
      syncUrl();
      const url = shareUrl().toString();
      const result = readResult(root);
      if (typeof navigator.share === 'function') {
        try {
          await navigator.share({
            title: title,
            text: result ? (result.label + ': ' + result.value) : title,
            url: url
          });
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
      }
      if (await copyText(url)) showToast('Link copied');
      else showToast('Could not copy link');
    });

    copyBtn.addEventListener('click', async function () {
      const result = readResult(root);
      if (!result) return;
      const ok = await copyText(plainResult(title, result));
      if (!ok) {
        status.textContent = 'Copy failed';
        return;
      }
      copyBtn.textContent = 'Copied';
      status.textContent = 'Result copied';
      setTimeout(function () {
        if (!copyBtn.isConnected) return;
        copyBtn.textContent = 'Copy result';
        status.textContent = '';
      }, 1500);
    });

    const csvBtn = bar.querySelector('[data-action="csv"]');
    if (csvBtn) csvBtn.addEventListener('click', function () {
      try {
        if (typeof config.prepare === 'function' && config.prepare() === false) return;
        let text = '';
        if (csvKind === 'timesheet') {
          const rows = config.getTable();
          text = toCsv([['Day', 'Start', 'End', 'Break minutes', 'Paid minutes', 'Gross pay USD']].concat(rows)) + '\n';
        } else if (csvKind === 'business-days') {
          text = businessCsv(inputs());
        } else if (csvKind === 'summary') {
          const result = readResult(root);
          if (!result) throw new Error('Calculate a result before exporting.');
          text = summaryCsv(inputs(), result);
        }
        if (text) download(id + '.csv', text);
      } catch (err) {
        if (typeof config.onError === 'function') config.onError(err);
      }
    });

    printBtn.addEventListener('click', function () {
      fill();
      window.print();
    });

    form.addEventListener('input', syncUrl);
    form.addEventListener('change', syncUrl);
    form.addEventListener('reset', function () { setTimeout(syncUrl, 0); });

    const state = { fill: fill, destroy: function () { if (active === state) active = null; } };
    active = state;
    update();
    return { update: update, destroy: state.destroy, fill: fill };
  }

  window.TimePuncherShare = { attach: attach, prefill: prefill, readResult: readResult };
})();
