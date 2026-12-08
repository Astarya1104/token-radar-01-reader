// The radar's enhancement: sort, filter and a per-protocol detail view for a human reader. Every number
// the page must convey is already static text in index.html; this script only re-orders and expands it.
(function () {
  var R = window.RADAR;
  if (!R || !R.rows) return;
  // The board arrives columnar (row values in ROW_KEYS order, prose interned in dict) so the file fits
  // its byte cap. Rebuild the row objects the rest of this script works with.
  if (R.row_keys && R.dict) {
    var K = R.row_keys, D = R.dict;
    // Only c, x and ar hold interned prose indices; every other column is a plain number, so
    // mapping D[v] for those would collide with dict indices (a rank of 1 would become a chain).
    var PROSE = { c: 1, x: 1, ar: 1 };
    var P = window.RADAR_PROSE || {};
    R.rows = R.rows.map(function (a) {
      var o = {};
      for (var i = 0; i < K.length; i++) {
        var v = a[i];
        o[K[i]] = (PROSE[K[i]] && D[v] !== undefined) ? D[v] : v;
      }
      o.steps = (o.st || []).map(function (s) { return D[s] !== undefined ? D[s] : s; });
      var p = P[String(o.r)] || {};
      o.vd = p.vd; o.bvl = p.bvl; o.y = p.y; o.wd = p.wd; o.dn = p.dn;
      return o;
    });
  }
  document.body.className += ' enhanced';
  function usd(n) {
    if (n >= 1e12) return '$' + (n / 1e12).toFixed(2) + 'tn';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'bn';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'm';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(0) + 'k';
    return '$' + Math.round(n);
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }
  function fill(t, r) {
    return String(t)
      .split('{name}').join(r.n)
      .split('{chain}').join(r.x || 'its main chain')
      .split('{deposit}').join(usd(r.d))
      .split('{hold}').join(String(r.k))
      .split('{lock}').join(String(r.k))
      .split('{gas}').join('$' + r.g)
      .split('{band}').join('')
      .split('{category}').join(r.c || '')
      .split('{p}').join(String(Math.round(r.p * 100)))
      .split('{n}').join(String(r.pn || ''))
      .split('{labelled}').join(String(r.pn || ''))
      .split('{share}').join(String(r.ps || ''));
  }
  // Build the panel the enhanced view lives in, after the static board table.
  var board = document.getElementById('board');
  if (board) {
    var panel = el('section', 'panel wide enhanced-only');
    panel.id = 'explorer';
    panel.appendChild(el('h2', null, 'Explore the board — sort, filter, open a protocol'));
    panel.appendChild(el('p', 'hint', 'This panel is the enhancement the static table does not need: the same rows, sortable and filterable, with every protocol\u2019s plan and downside on its own card.'));
    var controls = el('div', 'controls');
    var sortLabel = el('label'); sortLabel.appendChild(document.createTextNode('sort '));
    var sel = el('select');
    [['rank','by rank'],['range','by range width'],['odds','by peer odds'],['tvl','by TVL'],['net','by net $/hour'],['dnf','do-not-farm first']].forEach(function (o) {
      var op = el('option', null, o[1]); op.value = o[0]; sel.appendChild(op);
    });
    sortLabel.appendChild(sel);
    var filtLabel = el('label'); filtLabel.appendChild(document.createTextNode('filter '));
    var q = el('input'); q.type = 'search'; q.placeholder = 'protocol, category, chain';
    filtLabel.appendChild(q);
    var shown = el('span', 'shown');
    controls.appendChild(sortLabel); controls.appendChild(filtLabel); controls.appendChild(shown);
    panel.appendChild(controls);
    var list = el('ol', 'rows');
    panel.appendChild(list);
    board.appendChild(panel);
    function draw() {
      var rows = R.rows.slice();
      var s = q.value.trim().toLowerCase();
      if (s) rows = rows.filter(function (r) { return ((r.n||'') + ' ' + (r.c||'') + ' ' + (r.x||'')).toLowerCase().indexOf(s) >= 0; });
      var m = sel.value;
      if (m === 'range') rows.sort(function (a, b) { return (a.hi - a.lo) - (b.hi - b.lo) || a.r - b.r; });
      else if (m === 'odds') rows.sort(function (a, b) { return b.p - a.p || a.r - b.r; });
      else if (m === 'tvl') rows.sort(function (a, b) { return b.t - a.t || a.r - b.r; });
      else if (m === 'net') rows.sort(function (a, b) { return b.n0 - a.n0 || a.r - b.r; });
      else if (m === 'dnf') rows.sort(function (a, b) { return b.dnf - a.dnf || a.r - b.r; });
      else rows.sort(function (a, b) { return a.r - b.r; });
      list.textContent = '';
      rows.forEach(function (r) {
        var d = el('details', 'row');
        var sum = el('summary');
        sum.appendChild(el('span', 'rank', '#' + r.r));
        sum.appendChild(el('span', 'rng', r.lo + '\u2013' + r.hi));
        var nm = el('span', 'name', r.n);
        nm.appendChild(el('small', null, (r.c || '') + ' \u00b7 ' + (r.x || '')));
        sum.appendChild(nm);
        sum.appendChild(el('span', 'value', usd(r.v)));
        sum.appendChild(el('span', 'odds', r.p.toFixed(3)));
        sum.appendChild(el('span', 'downside', r.dnf ? 'do not farm' : 'net ' + r.n0.toFixed(1) + '/h'));
        d.appendChild(sum);
        var det = el('div', 'detail');
        var grid = el('div', 'metrics');
        [['deposit', usd(r.d)], ['days held', r.k], ['grant', '$' + r.gr.toFixed(2)], ['gas', '$' + r.g],
         ['net $/hour', r.n0.toFixed(1)], ['break-even', r.be + '%'], ['rank range', r.lo + '\u2013' + r.hi],
         ['TVL', usd(r.t)], ['implied value', usd(r.v)], ['peer odds', r.p.toFixed(3)]
        ].forEach(function (mm) {
          var box = el('div', 'metric');
          box.appendChild(el('div', 'l', mm[0]));
          box.appendChild(el('div', 'v', mm[1]));
          grid.appendChild(box);
        });
        det.appendChild(grid);
        det.appendChild(el('h3', null, 'The verdict'));
        det.appendChild(el('p', null, fill(r.vd, r)));
        det.appendChild(el('h3', null, 'Break-even'));
        det.appendChild(el('p', null,
          'Ranking and odds have to be right together. The peer odds are ' + Math.round(r.p * 100) + '%, and the plan\u2019s own gas needs at least ' +
          r.be + '% to have a chance of coming back. ' + (r.dnf
            ? 'Below that, so the plan is marked do not farm on its arithmetic alone.'
            : 'Above the line, but only just \u2014 the margin is ' + (r.n0.toFixed(1)) + ' USD per hour.')));
        det.appendChild(el('h3', null, 'Withdrawability'));
        det.appendChild(el('p', null,
          'The plan holds for ' + r.k + ' days' + (r.pl === r.pn ? '' : ',' + ' with a withdrawal path tested before the deposit') +
          '. Unlocks can move; read the protocol\u2019s own lock terms before depositing.'));
        det.appendChild(el('h3', null, 'The downside, plainly'));
        det.appendChild(el('p', null,
          'If the protocol never launches a token, the ' + usd(r.d) + ' deposit comes back and the ' + usd(r.g) +
          ' of gas does not: about ' + usd(r.w) + ' lost, and ' + r.h + ' hours spent.'));
        det.appendChild(el('h3', null, 'Peer odds \u2014 why this number'));
        det.appendChild(el('p', null,
          'Of the ' + r.pn + ' comparable projects \u2014 this protocol\u2019s TVL band, this protocol\u2019s age \u2014 ' +
          r.pl + ' launched a token, ' + Math.round(r.ps) + '%. That share is this row\u2019s odds.'));
        det.appendChild(el('h3', null, 'Farm plan \u2014 ' + (r.ar || 'generic') + ' archetype'));
        var ol = el('ol');
        (r.steps || []).forEach(function (st) { ol.appendChild(el('li', null, fill(st, r))); });
        det.appendChild(ol);
        d.appendChild(det);
        list.appendChild(d);
      });
      shown.textContent = rows.length + ' of ' + R.rows.length + ' rows';
    }
    sel.addEventListener('change', draw);
    q.addEventListener('input', draw);
    draw();
  }
})();
