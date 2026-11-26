/* Détection des cases d'une planche de BD (découpage récursif le long des gouttières).
   Entrée : un canvas ou une image de la page. Sortie : liste de cases dans l'ordre de lecture
   (haut → bas, gauche → droite), en coordonnées normalisées 0..1 : {x, y, w, h}. */

const AW = 600; // largeur d'analyse

export function detectPanels(src, dbg) {
  const sw = src.naturalWidth || src.width, sh = src.naturalHeight || src.height;
  if (!sw || !sh) return [];
  const W = AW, H = Math.round(AW * sh / sw);
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0, W, H);
  const d = ctx.getImageData(0, 0, W, H).data;
  const g = new Uint8Array(W * H);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (d[j] * 299 + d[j + 1] * 587 + d[j + 2] * 114) / 1000;

  // couleur du fond (gouttières) : médiane d'une bande sur le pourtour de la page
  const border = [];
  const m = Math.max(2, Math.round(W * 0.012));
  for (let x = 0; x < W; x += 2) for (let k = 0; k < m; k++) { border.push(g[k * W + x], g[(H - 1 - k) * W + x]); }
  for (let y = 0; y < H; y += 2) for (let k = 0; k < m; k++) { border.push(g[y * W + k], g[y * W + W - 1 - k]); }
  border.sort((a, b) => a - b);
  const bgv = border[border.length >> 1];
  const dark = bgv < 90;
  const tol = dark ? 45 : Math.max(28, Math.min(60, (255 - bgv) + 30));
  const bg = new Uint8Array(W * H);
  for (let i = 0; i < g.length; i++) bg[i] = Math.abs(g[i] - bgv) <= tol ? 1 : 0;

  if (dbg) { dbg.W = W; dbg.H = H; dbg.bgv = bgv; dbg.tol = tol; dbg.rows = []; for (let y = 0; y < H; y++) { let s = 0; for (let x = 0; x < W; x++) s += bg[y * W + x]; dbg.rows.push(+(s / W).toFixed(3)); } }
  // une ligne (ou colonne) est une gouttière si elle est presque entièrement « fond »
  // et qu'elle ne traverse aucun trait continu (bordure de case qui la coupe perpendiculairement)
  const at = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? 1 : bg[y * W + x]);
  if (dbg) { dbg.rl = []; for (let y = 0; y < H; y++) { let n = 0, line = 0; for (let x = 0; x < W; x++) if (!bg[y * W + x]) { n++; if (!at(x, y - 2) && !at(x, y + 2) && !at(x, y - 4) && !at(x, y + 4)) line++; } dbg.rl.push(`${(n / W).toFixed(2)}/${(line / W).toFixed(2)}`); } }
  const edgeX = Math.round(W * 0.015), edgeY = Math.round(H * 0.012); // bords du scan ignorés
  function gapRow(y, x0, x1, rel) {
    const len = x1 - x0; let n = 0, line = 0;
    for (let x = x0; x < x1; x++) if (!bg[y * W + x]) { n++; if (x > edgeX && x < W - edgeX && !at(x, y - 2) && !at(x, y + 2) && !at(x, y - 4) && !at(x, y + 4)) line++; }
    return rel ? n <= len * 0.35 && line <= len * 0.03 : n <= len * 0.07 && line <= Math.max(1, len * 0.004);
  }
  function gapCol(x, y0, y1, rel) {
    const len = y1 - y0; let n = 0, line = 0;
    for (let y = y0; y < y1; y++) if (!bg[y * W + x]) { n++; if (y > edgeY && y < H - edgeY && !at(x - 2, y) && !at(x + 2, y) && !at(x - 4, y) && !at(x + 4, y)) line++; }
    return rel ? n <= len * 0.35 && line <= len * 0.03 : n <= len * 0.07 && line <= Math.max(1, len * 0.004);
  }

  const minGap = 3;              // épaisseur mini d'une gouttière (px d'analyse)
  const minW = W * 0.07, minH = H * 0.045;
  const leaves = [];

  function splits(x0, y0, x1, y1, horiz, rel) {
    const len = horiz ? x1 - x0 : y1 - y0;
    const n0 = horiz ? y0 : x0, n1 = horiz ? y1 : x1;
    const isGap = [];
    for (let k = n0; k < n1; k++) {
      isGap.push(horiz ? gapRow(k, x0, x1, rel) : gapCol(k, y0, y1, rel));
    }
    // en mode souple : une gouttière n'est retenue que si un trait de cadre la borde des deux côtés
    if (rel) {
      const ink = (k) => {
        if (k < n0 || k >= n1) return false;
        let c = 0;
        if (horiz) { for (let x = x0; x < x1; x++) c += 1 - bg[k * W + x]; }
        else { for (let y = y0; y < y1; y++) c += 1 - bg[y * W + k]; }
        return c >= len * 0.6;
      };
      let k = 0;
      while (k < isGap.length) {
        if (!isGap[k]) { k++; continue; }
        let e = k; while (e < isGap.length && isGap[e]) e++;
        const a = n0 + k, b = n0 + e;
        const ok = (ink(a - 1) || ink(a - 2) || ink(a - 3)) && (ink(b) || ink(b + 1) || ink(b + 2));
        if (!ok && k > 0 && e < isGap.length) for (let q = k; q < e; q++) isGap[q] = false;
        k = e;
      }
    }
    // segments de contenu séparés par des gouttières
    const segs = [];
    let k = 0;
    while (k < isGap.length) {
      while (k < isGap.length && isGap[k]) k++;
      const a = k;
      while (k < isGap.length) {
        if (isGap[k]) { let e = k; while (e < isGap.length && isGap[e]) e++; if (e - k >= minGap || e === isGap.length) break; k = e; } else k++;
      }
      if (k > a) segs.push([n0 + a, n0 + k]);
    }
    return segs;
  }

  function trim(x0, y0, x1, y1) {
    while (y0 < y1 && gapRow(y0, x0, x1)) y0++;
    while (y1 > y0 && gapRow(y1 - 1, x0, x1)) y1--;
    while (x0 < x1 && gapCol(x0, y0, y1)) x0++;
    while (x1 > x0 && gapCol(x1 - 1, y0, y1)) x1--;
    return [x0, y0, x1, y1];
  }

  function cut(x0, y0, x1, y1, horiz, depth, triedOther, rel) {
    [x0, y0, x1, y1] = trim(x0, y0, x1, y1);
    if (x1 - x0 < 4 || y1 - y0 < 4) return;
    let segs = splits(x0, y0, x1, y1, horiz, rel);
    // retire les miettes (n° de page, petits textes) en les rattachant au voisin
    const small = (s) => (s[1] - s[0]) < (horiz ? minH : minW);
    if (segs.length > 1) {
      const kept = [];
      const narrow = (s) => { // n° de page, signature : contenu étroit → ignoré
        const [a0, b0, a1, b1] = horiz ? trim(x0, s[0], x1, s[1]) : trim(s[0], y0, s[1], y1);
        return horiz ? (a1 - a0) < (x1 - x0) * 0.3 : (b1 - b0) < (y1 - y0) * 0.3;
      };
      segs = segs.filter((s) => !(small(s) && narrow(s)));
      for (const s of segs) {
        if (small(s) && kept.length) kept[kept.length - 1][1] = s[1];
        else if (small(s)) kept.push([s[0], s[1], 'pending']);
        else if (kept.length && kept[kept.length - 1][2] === 'pending') kept[kept.length - 1] = [kept[kept.length - 1][0], s[1]];
        else kept.push([s[0], s[1]]);
      }
      segs = kept.map((s) => [s[0], s[1]]);
    }
    if (segs.length > 1 && depth < 6) {
      for (const [a, b] of segs) {
        if (horiz) cut(x0, a, x1, b, false, depth + 1, false, rel);
        else cut(a, y0, b, y1, true, depth + 1, false, rel);
      }
      return;
    }
    if (!triedOther && depth < 6) return cut(x0, y0, x1, y1, !horiz, depth + 1, true, rel);
    // grande zone non découpée : 2e passe tolérante (dessins qui débordent sur les gouttières)
    if (!rel && (x1 - x0) * (y1 - y0) > W * H * 0.16) {
      const before = leaves.length;
      cut(x0, y0, x1, y1, true, 0, false, true);
      if (leaves.length - before > 1) return;
      leaves.length = before;
    }
    leaves.push([x0, y0, x1, y1]);
  }

  cut(0, 0, W, H, true, 0, false);

  // nettoyage : retire le bruit (logos, n° de page isolés)
  const area = W * H;
  let out = leaves.filter(([x0, y0, x1, y1]) => (x1 - x0) * (y1 - y0) > area * 0.012 && x1 - x0 > minW * 0.8 && y1 - y0 > minH * 0.8);
  return out.map(([x0, y0, x1, y1]) => ({ x: x0 / W, y: y0 / H, w: (x1 - x0) / W, h: (y1 - y0) / H }));
}
