// js/views/accounts.js
import { getState, setState } from "../state.js";
import { saveConfig, forcePersistLocal } from "../firebase-service.js";
import { fmt, uid, escapeHtml, debounce, sum, fmtDate, todayISO, curMonth, monthLabel } from "../utils.js";
import { ACCOUNT_TYPES, PALETTE } from "../config.js";
import { openModal, closeModal, toast, confirmDialog, submitOnce, moneyPreview } from "../components/modals.js";
import { donut, lineTrend } from "../components/charts.js";

// Patrimonio actual = líquido en cuentas + lo que te deben − lo que debes.
// Las cuentas tipo "Por cobrar" NO son líquido: cuentan como "te deben", no como disponible.
export function netWorthNow(s) {
  const accts = s.accounts || [];
  const disponible = sum(accts.filter((a) => a.type !== "Por cobrar"), (a) => +a.balance || 0);
  const porCobrarAcct = sum(accts.filter((a) => a.type === "Por cobrar"), (a) => +a.balance || 0);
  const debts = s.debts || [];
  const deudas = sum(debts.filter((d) => d.tipo === "debo" || d.tipo === "tarjeta"), (d) => +d.saldo || 0);
  const meDeben = sum(debts.filter((d) => d.tipo === "me_deben"), (d) => +d.saldo || 0) + porCobrarAcct;
  return { disponible, porCobrar: porCobrarAcct, deudas, meDeben, patrimonio: disponible + meDeben - deudas };
}

// guarda (o reemplaza) la foto del patrimonio del mes actual
async function captureSnapshot(root) {
  const s = getState();
  const ym = curMonth();
  const nw = netWorthNow(s);
  const porCuenta = Object.fromEntries((s.accounts || []).map((a) => [a.id, +a.balance || 0]));
  const snap = { ym, fecha: todayISO(), ...nw, porCuenta };
  const snapshots = [...(s.snapshots || []).filter((x) => x.ym !== ym), snap].sort((a, b) => a.ym.localeCompare(b.ym));
  setState({ snapshots });
  await saveConfig(s.user.uid, { profile: s.profile, cats: s.cats, budgets: s.budgets, accounts: s.accounts, payMethods: s.payMethods, snapshots });
  forcePersistLocal(s.user.uid);
  renderAccounts(root);
  toast("Patrimonio de " + monthLabel(ym) + " guardado");
}

let savScope = "all"; // ámbito de la gráfica de evolución: "all" o id de cuenta

const persist = debounce(async () => {
  const s = getState();
  await saveConfig(s.user.uid, { profile: s.profile, cats: s.cats, budgets: s.budgets, accounts: s.accounts, payMethods: s.payMethods });
  forcePersistLocal(s.user.uid);
}, 500);

// cuentas que ganan rendimiento y conviene actualizar cada semana
const YIELD_TYPES = ["Ahorro", "Inversión", "Corriente"];
// días entre dos fechas ISO (b - a)
export function daysBetweenISO(a, b) {
  if (!a || !b) return 999;
  return Math.round((new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000);
}
// ¿esta cuenta necesita que registres su saldo esta semana?
export function acctNeedsUpdate(a, today) {
  if (!YIELD_TYPES.includes(a.type)) return false;
  if (!a.lastSaldoUpdate) return true;
  const d = daysBetweenISO(a.lastSaldoUpdate, today);
  const isFriday = new Date(today + "T00:00:00").getDay() === 5;
  return d >= 7 || (isFriday && d >= 5);
}
// total que ha "crecido tu dinero" en una cuenta (suma de rendimientos registrados)
const rendTotal = (a) => sum((a.movs || []).filter((m) => m.kind === "rendimiento"), (m) => m.amount);

// Rendimiento por mes de una cuenta (solo si tiene rendimientos registrados).
// % mensual = rendimientos del mes / saldo al inicio del mes (reconstruido desde el saldo actual
// restando los movimientos posteriores). El primer mes puede ser parcial (desde el primer registro)
// y el mes actual está en curso.
export function rendMensual(a) {
  const movs = (a.movs || []).filter((m) => m.date);
  const rends = movs.filter((m) => m.kind === "rendimiento");
  if (!rends.length) return [];
  const meses = [...new Set(rends.map((m) => m.date.slice(0, 7)))].sort();
  const primero = movs.map((m) => m.date).sort()[0], hoyMes = curMonth();
  return meses.map((mes) => {
    const rend = sum(rends.filter((m) => m.date.slice(0, 7) === mes), (m) => +m.amount || 0);
    const saldoIni = (+a.balance || 0) - sum(movs.filter((m) => m.date >= mes + "-01"), (m) => +m.amount || 0);
    const pct = saldoIni > 0 ? rend / saldoIni : null;
    return { mes, rend, saldoIni, pct, ea: pct != null ? Math.pow(1 + pct, 12) - 1 : null,
      parcial: primero.slice(0, 7) === mes && +primero.slice(8, 10) > 3, enCurso: mes === hoyMes };
  });
}
const pctTxt = (p, dec = 2) => (p == null ? "—" : (p * 100).toFixed(dec).replace(".", ",") + "%");

// tarjeta "Rendimiento mensual por cuenta" (últimos 6 meses con rendimientos)
function rendMensualCard(accts) {
  const cuentas = accts.map((a) => ({ a, rm: rendMensual(a) })).filter((x) => x.rm.length);
  if (!cuentas.length) return "";
  const meses = [...new Set(cuentas.flatMap((x) => x.rm.map((r) => r.mes)))].sort().reverse().slice(0, 6);
  const celda = (r) => r ? `<div style="color:${r.rend >= 0 ? "var(--green)" : "var(--red)"}">${r.rend >= 0 ? "+" : "−"}${fmt(Math.abs(r.rend))}</div><div class="tiny muted">${pctTxt(r.pct)}${r.parcial || r.enCurso ? " *" : ""}</div>` : `<span class="muted">—</span>`;
  return `<div class="card mb-3"><div class="card-title">📅 Rendimiento mensual por cuenta</div>
    <div style="overflow-x:auto"><table class="small" style="width:100%;border-collapse:collapse">
      <tr class="tiny muted"><td style="padding:4px 6px">Mes</td>${cuentas.map((x) => `<td style="padding:4px 6px;text-align:right">${escapeHtml(x.a.name)}</td>`).join("")}${cuentas.length > 1 ? `<td style="padding:4px 6px;text-align:right">Total</td>` : ""}</tr>
      ${meses.map((mes) => {
        const fila = cuentas.map((x) => x.rm.find((r) => r.mes === mes));
        const tot = sum(fila.filter(Boolean), (r) => r.rend);
        return `<tr style="border-top:1px solid var(--line)"><td style="padding:6px">${escapeHtml(monthLabel(mes))}</td>
          ${fila.map((r) => `<td style="padding:6px;text-align:right">${celda(r)}</td>`).join("")}
          ${cuentas.length > 1 ? `<td style="padding:6px;text-align:right;font-weight:600;color:var(--green)">${fmt(tot)}</td>` : ""}</tr>`;
      }).join("")}
    </table></div>
    <p class="tiny muted mt-2" style="margin-bottom:0">El % es el rendimiento del mes sobre el saldo con que empezó el mes. * Mes parcial (desde que empezaste a registrar) o en curso. Sale de lo que registras con "Actualizar saldo".</p>
  </div>`;
}

// Rentabilidad aproximada de una cuenta: toma el último rendimiento registrado, lo divide por
// el saldo justo antes de ese rendimiento, y lo anualiza (E.A.) según los días del intervalo.
// Es una estimación (los aportes y el momento exacto no se modelan al 100%).
function yieldEstimate(a) {
  const movs = (a.movs || []).slice().sort((x, y) => (x.date || "").localeCompare(y.date || "") || (x.id > y.id ? 1 : -1));
  const rends = movs.filter((m) => m.kind === "rendimiento");
  if (!rends.length) return null;
  const last = rends[rends.length - 1];
  const anchor = +a.balance || 0;
  const totalAll = movs.reduce((s, m) => s + (+m.amount || 0), 0);
  let balanceBefore = anchor - totalAll;                 // saldo antes del primer movimiento
  for (const m of movs) { if (m.id === last.id) break; balanceBefore += (+m.amount || 0); }
  if (balanceBefore <= 0) return null;
  const r = (+last.amount || 0) / balanceBefore;
  const idx = movs.findIndex((m) => m.id === last.id);
  let days = idx > 0 ? daysBetweenISO(movs[idx - 1].date, last.date) : 7;
  if (!days || days <= 0) days = 7;
  const ea = Math.pow(1 + r, 365 / days) - 1;
  return { r, days, ea };
}

// Reconstruye la evolución del saldo a partir de los movimientos registrados.
// Ancla al saldo actual real y va restando hacia atrás; agrupa por fecha (un punto por día con movimiento).
function savingsSeries(accts, scope) {
  const list = scope === "all" ? accts : accts.filter((a) => a.id === scope);
  const anchor = sum(list, (a) => +a.balance || 0);
  const movs = [];
  list.forEach((a) => (a.movs || []).forEach((m) => movs.push(m)));
  if (movs.length < 2) return null;
  movs.sort((a, b) => (a.date || "").localeCompare(b.date || "") || (a.id > b.id ? 1 : -1));
  const totalMov = sum(movs, (m) => +m.amount || 0);
  let running = anchor - totalMov;           // saldo antes del primer movimiento
  const byDate = new Map();
  movs.forEach((m) => { running += (+m.amount || 0); byDate.set(m.date, running); });
  const dates = [...byDate.keys()];
  if (dates.length < 2) return null;          // necesita al menos 2 fechas distintas
  return {
    labels: dates.map((d) => fmtDate(d)),
    values: dates.map((d) => Math.round(byDate.get(d))),
    rend: sum(movs.filter((m) => m.kind === "rendimiento"), (m) => m.amount),
    aportes: sum(movs.filter((m) => m.kind === "aporte"), (m) => m.amount),
  };
}

export function renderAccounts(root) {
  const s = getState();
  const accts = s.accounts || [];
  const total = sum(accts, (a) => a.balance);                                   // todas (para distribución)
  const disponibleLiq = sum(accts.filter((a) => a.type !== "Por cobrar"), (a) => +a.balance || 0); // líquido
  const porCobrar = sum(accts.filter((a) => a.type === "Por cobrar"), (a) => +a.balance || 0);
  const today = todayISO();
  const pend = accts.filter((a) => acctNeedsUpdate(a, today));
  const rendGlobal = sum(accts, (a) => rendTotal(a));

  // KPIs de rendimiento (a partir de los movimientos de las cuentas)
  const curY = today.slice(0, 4);
  const allMovs = accts.flatMap((a) => a.movs || []);
  const rendYTD = sum(allMovs.filter((m) => m.kind === "rendimiento" && (m.date || "").slice(0, 4) === curY), (m) => m.amount);
  const aportesTot = sum(allMovs.filter((m) => m.kind === "aporte"), (m) => m.amount);
  const rendMonths = new Set(allMovs.filter((m) => m.kind === "rendimiento").map((m) => (m.date || "").slice(0, 7)).filter(Boolean)).size || 1;
  const rendProm = rendGlobal / rendMonths;
  const eas = accts.map((a) => yieldEstimate(a)).filter(Boolean).map((y) => y.ea);
  const eaAvg = eas.length ? eas.reduce((a, b) => a + b, 0) / eas.length : null;
  const kpiBox = (label, val, col) => `<div class="kpi"><div class="k-label">${label}</div><div class="k-val sm"${col ? ` style="color:${col}"` : ""}>${val}</div></div>`;

  root.innerHTML = `
    <h2 class="page-title disp">Cuentas y ahorro</h2>
    <p class="page-sub">Dónde está tu dinero y cómo se distribuye</p>

    <div class="kpi mb-3" style="background:linear-gradient(135deg,#1d272c,#161e22)">
      <div class="k-label">Total disponible${porCobrar ? " (líquido)" : ""}</div>
      <div class="k-val">${fmt(disponibleLiq)}</div>
      ${porCobrar ? `<div class="tiny muted" style="margin-top:4px">+ ${fmt(porCobrar)} por cobrar (no líquido)</div>` : ""}
      ${rendGlobal ? `<div class="tiny" style="color:var(--green);margin-top:4px">↑ ${fmt(rendGlobal)} registrado en rendimientos</div>` : ""}
    </div>

    ${rendGlobal ? `<div class="card mb-3"><div class="card-title">Rendimientos</div>
      <div class="grid-kpi">
        ${kpiBox("Total ganado", fmt(rendGlobal), "var(--green)")}
        ${kpiBox("Este año", fmt(rendYTD), "var(--green)")}
        ${kpiBox("Prom./mes", fmt(rendProm))}
        ${kpiBox("Aportes", fmt(aportesTot))}
        ${eaAvg != null ? kpiBox("Rentab. prom", "≈ " + (eaAvg * 100).toFixed(1) + "% E.A.", "var(--green)") : ""}
      </div></div>` : ""}

    ${rendMensualCard(accts)}

    ${pend.length ? `<div class="card mb-3" style="border:1px solid var(--gold)">
      <div class="card-title">📈 Actualiza el saldo de esta semana</div>
      <p class="tiny muted" style="margin:-4px 0 10px">Registra cuánto crecieron tus cuentas (rendimientos) y cualquier aporte extra. Se sugiere cada viernes.</p>
      ${pend.map((a) => `<div class="row between" style="align-items:center;padding:7px 0;border-top:1px solid var(--line)">
        <div class="flex1" style="min-width:0"><div class="small bold ellipsis">${escapeHtml(a.name)}</div>
          <div class="tiny muted">${a.lastSaldoUpdate ? "hace " + daysBetweenISO(a.lastSaldoUpdate, today) + " días" : "sin registrar aún"}</div></div>
        <button class="btn btn-primary btn-sm" data-upd="${a.id}">Actualizar</button></div>`).join("")}
    </div>` : ""}

    ${accts.length ? `<div class="card mb-3"><div class="card-title">Distribución por cuenta</div>
      <div class="chart-box" style="height:210px"><canvas id="ch-acct"></canvas></div>
      <div id="acct-leg" class="row wrap gap-2 mt-2"></div></div>

      <div class="card mb-3"><div class="card-title">Por tipo de cuenta</div><div id="by-type"></div></div>` : ""}

    ${accts.some((a) => (a.movs || []).length) ? `<div class="card mb-3">
      <div class="row between mb-2" style="align-items:center"><div class="card-title" style="margin:0">Así ha crecido tu dinero</div>
        <select id="sav-scope" class="input" style="width:auto"></select></div>
      <div id="sav-wrap"></div></div>` : ""}

    ${patrimonioCard(s)}

    <div class="card mb-3">
      <div class="row between mb-3"><div class="card-title" style="margin:0">Tus cuentas</div>
        <div class="row gap-2">
          ${accts.length >= 2 ? `<button id="transfer-acct" class="btn btn-ghost btn-sm">⇄ Transferir</button>` : ""}
          <button id="add-acct" class="btn btn-primary btn-sm">+ Cuenta</button></div></div>
      <div id="acct-list"></div>
    </div>`;

  root.querySelector("#add-acct").onclick = () => openAcctModal(root);
  const trBtn = root.querySelector("#transfer-acct"); if (trBtn) trBtn.onclick = () => openTransferModal(root);
  root.querySelectorAll("[data-upd]").forEach((b) => b.onclick = () => openUpdateModal(root, b.getAttribute("data-upd")));
  drawList(root);

  if (accts.length) {
    donut("ch-acct", accts.map((a) => a.name), accts.map((a) => a.balance));
    root.querySelector("#acct-leg").innerHTML = accts.map((a, i) =>
      `<span class="tiny muted row gap-1"><span style="width:9px;height:9px;border-radius:3px;background:${PALETTE[i % PALETTE.length]}"></span>${escapeHtml(a.name)} ${total ? ((a.balance / total) * 100).toFixed(0) : 0}%</span>`).join("");

    const byType = {};
    accts.forEach((a) => { byType[a.type] = (byType[a.type] || 0) + (+a.balance || 0); });
    root.querySelector("#by-type").innerHTML = Object.entries(byType).sort((a, b) => b[1] - a[1]).map(([t, v]) => `
      <div class="dane-row"><span class="muted">${escapeHtml(t)}</span>
        <div class="bar" style="height:7px"><span style="width:${total ? (v / total) * 100 : 0}%;background:var(--gold)"></span></div>
        <span style="text-align:right">${fmt(v)}</span></div>`).join("");
  }

  drawSavings(root);

  // patrimonio mensual: botón para guardar la foto + gráfica de evolución
  const snapBtn = root.querySelector("#snap-save");
  if (snapBtn) snapBtn.onclick = () => captureSnapshot(root);
  const snaps = (s.snapshots || []).slice().sort((a, b) => a.ym.localeCompare(b.ym));
  if (snaps.length >= 2 && root.querySelector("#ch-nw")) {
    lineTrend("ch-nw", snaps.map((x) => monthLabel(x.ym)), snaps.map((x) => Math.round(x.patrimonio || 0)));
  }
}

// tarjeta "Patrimonio mensual": patrimonio actual, aviso de cierre de mes y evolución mes a mes
function patrimonioCard(s) {
  const nw = netWorthNow(s);
  const ym = curMonth(), snaps = s.snapshots || [];
  const yaEsteMed = snaps.some((x) => x.ym === ym);
  const t = todayISO(), [y, m, d] = t.split("-").map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  const cierreMes = d >= lastDay - 2; // últimos 3 días del mes
  const aviso = (cierreMes && !yaEsteMed)
    ? `<div class="tiny" style="color:var(--gold);margin:2px 0 10px">📸 Es cierre de mes: revisa y actualiza los saldos de tus cuentas arriba, luego guarda la foto del patrimonio de <b>${monthLabel(ym)}</b>.</div>`
    : "";
  return `<div class="card mb-3" ${cierreMes && !yaEsteMed ? 'style="border:1px solid var(--gold)"' : ""}>
    <div class="card-title">🏛️ Patrimonio mensual</div>
    ${aviso}
    <div class="row between small" style="padding:3px 0"><span class="muted">Disponible (cuentas)</span><span>${fmt(nw.disponible)}</span></div>
    ${nw.meDeben ? `<div class="row between small" style="padding:3px 0"><span class="muted">+ Te deben</span><span style="color:var(--green)">${fmt(nw.meDeben)}</span></div>` : ""}
    ${nw.deudas ? `<div class="row between small" style="padding:3px 0"><span class="muted">− Debes</span><span style="color:var(--red)">${fmt(nw.deudas)}</span></div>` : ""}
    <div class="row between" style="padding:6px 0;border-top:1px solid var(--line);font-weight:700"><span>Patrimonio hoy</span><span style="color:${nw.patrimonio >= 0 ? "var(--green)" : "var(--red)"}">${fmt(nw.patrimonio)}</span></div>
    <button id="snap-save" class="btn ${yaEsteMed ? "btn-ghost" : "btn-primary"} btn-block btn-sm mt-2">📸 ${yaEsteMed ? "Actualizar" : "Guardar"} patrimonio de ${monthLabel(ym)}</button>
    ${snaps.length >= 2 ? `<div class="chart-box mt-3"><canvas id="ch-nw"></canvas></div>
      <p class="tiny muted mt-1">Evolución del patrimonio al cierre de cada mes.</p>` : `<p class="tiny muted mt-2">${yaEsteMed ? "Guardaste la foto de este mes. El próximo mes verás la evolución." : "Guarda la primera foto para empezar a ver tu patrimonio mes a mes."}</p>`}
  </div>`;
}

// gráfica "Así ha crecido tu dinero": evolución del saldo + rendimiento/aportes acumulados
function drawSavings(root) {
  const sel = root.querySelector("#sav-scope");
  if (!sel) return;
  const accts = getState().accounts || [];
  const withMovs = accts.filter((a) => (a.movs || []).length);
  if (savScope !== "all" && !withMovs.some((a) => a.id === savScope)) savScope = "all";
  sel.innerHTML = `<option value="all" ${savScope === "all" ? "selected" : ""}>Todas</option>` +
    withMovs.map((a) => `<option value="${a.id}" ${savScope === a.id ? "selected" : ""}>${escapeHtml(a.name)}</option>`).join("");
  sel.onchange = (e) => { savScope = e.target.value; drawSavings(root); };

  const wrap = root.querySelector("#sav-wrap");
  const ser = savingsSeries(accts, savScope);
  if (!ser) {
    wrap.innerHTML = `<div class="muted small">Registra el saldo unas semanas (con "Actualizar saldo") para ver aquí cómo crece tu dinero.</div>`;
    return;
  }
  const ye = savScope !== "all" ? yieldEstimate(accts.find((a) => a.id === savScope)) : null;
  wrap.innerHTML = `
    <div class="chart-box" style="height:200px"><canvas id="ch-sav"></canvas></div>
    <div class="row gap-2 mt-2 wrap">
      <div class="kpi flex1" style="min-width:100px"><div class="k-label">Rendimientos</div><div class="k-val sm" style="color:var(--green)">↑ ${fmt(ser.rend)}</div></div>
      <div class="kpi flex1" style="min-width:100px"><div class="k-label">Aportes</div><div class="k-val sm">${fmt(ser.aportes)}</div></div>
      ${ye ? `<div class="kpi flex1" style="min-width:100px"><div class="k-label">Rentab. aprox.</div><div class="k-val sm" style="color:var(--green)">≈ ${(ye.ea * 100).toFixed(1)}% <span class="tiny muted">E.A.</span></div></div>` : ""}
    </div>
    ${ye ? `<p class="tiny muted mt-2">Rentabilidad estimada del último rendimiento (${(ye.r * 100).toFixed(2)}% en ${ye.days} días), anualizada. Aproximada.</p>` : ""}`;
  lineTrend("ch-sav", ser.labels, ser.values);
}

function drawList(root) {
  const s = getState();
  const host = root.querySelector("#acct-list");
  const accts = s.accounts || [];
  const today = todayISO();
  if (!accts.length) { host.innerHTML = `<div class="muted small">Aún no tienes cuentas. Agrega tu cuenta de ahorros, efectivo, etc.</div>`; return; }
  host.innerHTML = accts.map((a, i) => {
    const nMovs = (a.movs || []).length;
    const meta = [escapeHtml(a.type)];
    if (a.lastSaldoUpdate) { const d = daysBetweenISO(a.lastSaldoUpdate, today); meta.push(d <= 0 ? "actualizada hoy" : `actualizada hace ${d} d`); }
    if (nMovs) meta.push(nMovs + " movim.");
    // rendimiento: el último mes completo; si solo hay el mes en curso, ese
    const rm = rendMensual(a), cerrados = rm.filter((r) => !r.enCurso), ult = cerrados[cerrados.length - 1] || rm[rm.length - 1];
    const rendLinea = ult ? `<div class="tiny" style="color:var(--green);margin-top:2px">↑ ${fmt(ult.rend)} en ${escapeHtml(monthLabel(ult.mes))}${ult.pct != null ? ` · ${pctTxt(ult.pct)} mensual` : ""}${ult.enCurso ? " (en curso)" : ""}</div>` : "";
    const ico = (attr, label, path, sz = 15) => `<button class="icon-btn" ${attr} aria-label="${label}" title="${label}"><svg width="${sz}" height="${sz}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="${path}"/></svg></button>`;
    return `
    <div style="padding:10px 0;border-bottom:1px solid var(--line)">
      <div class="row between" style="align-items:center;gap:10px">
        <div class="row" style="align-items:center;gap:8px;min-width:0;flex:1">
          <span class="tx-dot" style="background:${PALETTE[i % PALETTE.length]};flex:none"></span>
          <div class="tx-desc ellipsis" style="min-width:0">${escapeHtml(a.name)}</div></div>
        <div class="tx-amt" style="flex:none">${fmt(a.balance)}</div>
      </div>
      <div class="row between" style="align-items:center;gap:6px;margin-top:2px;padding-left:16px">
        <div style="min-width:0;flex:1"><div class="tx-meta">${meta.join(" · ")}</div>${rendLinea}</div>
        <div class="row" style="flex:none;gap:2px">
          ${ico(`data-upd="${a.id}"`, "Actualizar saldo / rendimiento", "M21 12a9 9 0 11-3-6.7L21 8M21 3v5h-5")}
          ${ico(`data-mov="${a.id}"`, "Movimientos de la cuenta", "M12 5v14M5 12h14")}
          ${ico(`data-edit="${a.id}"`, "Editar cuenta", "M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z")}
          ${ico(`data-del="${a.id}"`, "Eliminar cuenta", "M3 6h18M8 6V4h8v2m-9 0v14h10V6")}
        </div>
      </div>
    </div>`;
  }).join("");
  host.querySelectorAll("[data-upd]").forEach((b) => b.onclick = () => openUpdateModal(root, b.getAttribute("data-upd")));
  host.querySelectorAll("[data-mov]").forEach((b) => b.onclick = () => openMovsModal(root, b.getAttribute("data-mov")));
  host.querySelectorAll("[data-edit]").forEach((b) => b.onclick = () => openAcctModal(root, accts.find((a) => a.id === b.getAttribute("data-edit"))));
  host.querySelectorAll("[data-del]").forEach((b) => b.onclick = () => confirmDialog("¿Eliminar esta cuenta?", () => {
    setState({ accounts: s.accounts.filter((a) => a.id !== b.getAttribute("data-del")) }); persist(); renderAccounts(root);
  }));
}

// último movimiento de una cuenta (por fecha) y, si es un rendimiento, ese rendimiento
function ultimoRend(acct) {
  const u = (acct?.movs || []).slice()
    .sort((x, y) => (y.date || "").localeCompare(x.date || "") || (y.id > x.id ? 1 : -1))[0];
  return u?.kind === "rendimiento" ? u : null;
}
const movTxt = (m) => `${fmtDate(m.date)} · ${m.amount >= 0 ? "+" : "−"}${fmt(Math.abs(m.amount))}`;
// dos botones para elegir una opción (devuelve el HTML; leer la elegida con elegido(b, id))
const opciones = (id, ops, sel) => `<div class="row gap-2" data-opc="${id}">${ops.map(([v, t]) =>
  `<button type="button" class="chip flex1 ${v === sel ? "on" : ""}" data-v="${v}">${t}</button>`).join("")}</div>`;
function montarOpciones(b, onChange) {
  b.querySelectorAll("[data-opc]").forEach((g) => g.querySelectorAll("[data-v]").forEach((c) => c.onclick = () => {
    g.querySelectorAll("[data-v]").forEach((x) => x.classList.toggle("on", x === c)); onChange?.();
  }));
}
const elegido = (b, id) => b.querySelector(`[data-opc="${id}"] .on`)?.getAttribute("data-v");

function openAcctModal(root, acct) {
  const s = getState();
  const editing = !!acct;
  // si lo último registrado fue un rendimiento ("Actualizar saldo") y cambias el saldo, eliges si
  // ese rendimiento se corrige con la diferencia o se deja como está
  const lastRend = editing ? ultimoRend(acct) : null;
  const typeOpts = ACCOUNT_TYPES.map((t) => `<option ${acct?.type === t ? "selected" : ""}>${t}</option>`).join("");
  openModal(editing ? "Editar cuenta" : "Nueva cuenta", `
    <div class="field"><label class="label">Nombre</label><input id="a-name" class="input" placeholder="Ej: Banco Caja Social" value="${escapeHtml(acct?.name || "")}"></div>
    <div class="field"><label class="label">Tipo</label><select id="a-type" class="input">${typeOpts}</select></div>
    <div class="field"><label class="label">Saldo actual (COP)</label><input id="a-bal" class="input" type="number" value="${acct?.balance ?? ""}" placeholder="0"></div>
    ${lastRend ? `<div class="field" id="a-rendbox" style="display:none"><label class="label">Último rendimiento (${movTxt(lastRend)})</label>
      ${opciones("a-rend", [["corregir", "Corregirlo"], ["dejar", "Dejarlo así"]], "corregir")}</div>` : ""}
    <button id="a-save" class="btn btn-primary btn-block">${editing ? "Guardar cambios" : "Crear cuenta"}</button>`, {
    onMount(b) {
      moneyPreview(b.querySelector("#a-bal"));
      const rendBox = b.querySelector("#a-rendbox");
      if (rendBox) {
        montarOpciones(b);
        const ver = () => { rendBox.style.display = (+b.querySelector("#a-bal").value || 0) !== (+acct.balance || 0) ? "" : "none"; };
        b.querySelector("#a-bal").addEventListener("input", ver); ver();
      }
      submitOnce(b.querySelector("#a-save"), async () => {
        const name = b.querySelector("#a-name").value.trim();
        if (!name) return toast("Falta el nombre", true);
        const data = { name, type: b.querySelector("#a-type").value, balance: +b.querySelector("#a-bal").value || 0 };
        if (editing) {
          const delta = data.balance - (+acct.balance || 0);
          const fixRend = delta !== 0 && lastRend && elegido(b, "a-rend") === "corregir";
          const st = getState();
          setState({ accounts: st.accounts.map((a) => {
            if (a.id !== acct.id) return a;
            if (!fixRend) return { ...a, ...data };
            const movs = (a.movs || []).map((m) => m.id === lastRend.id ? { ...m, amount: (+m.amount || 0) + delta, saldoTras: data.balance } : m)
              .filter((m) => !(m.id === lastRend.id && m.amount === 0));
            return { ...a, ...data, movs };
          }) });
        }
        else setState({ accounts: [...s.accounts, { id: uid(), ...data }] });
        persist(); closeModal(); renderAccounts(root); toast(editing ? "Cuenta actualizada" : "Cuenta creada");
      });
    },
  });
}

// ===================== ACTUALIZAR SALDO (rendimiento semanal + aporte) =====================
// Escribes el nuevo total que ves en el banco; la app calcula el rendimiento y separa
// cualquier aporte extra. Todo queda como movimientos de la cuenta (no toca gastos/ingresos).
function openUpdateModal(root, acctId) {
  const s = getState();
  const acct = (s.accounts || []).find((a) => a.id === acctId);
  if (!acct) return;
  const saldoHoy = +acct.balance || 0;
  const previo = ultimoRend(acct);
  // al reemplazar: si el saldo sigue siendo el que dejó esa actualización, se vuelve al saldo de antes;
  // si ya se cambió a mano después, se parte del saldo actual
  const baseSinPrevio = previo ? (previo.saldoTras != null && +previo.saldoTras === saldoHoy ? saldoHoy - (+previo.amount || 0) : saldoHoy) : saldoHoy;
  let anterior = saldoHoy;

  openModal(`Actualizar saldo · ${escapeHtml(acct.name)}`, `
    ${previo ? `<div class="field"><label class="label">Actualización anterior (${movTxt(previo)})</label>
      ${opciones("u-prev", [["mantener", "Mantenerla"], ["borrar", "Borrarla y reemplazar"]], "mantener")}</div>` : ""}
    <div class="row between" style="padding:8px 0;border-bottom:1px solid var(--line)">
      <span class="small muted">Saldo anterior</span><span id="u-ant" class="small bold">${fmt(saldoHoy)}</span></div>
    <div class="field mt-3"><label class="label">Nuevo saldo total (lo que ves en el banco)</label>
      <input id="u-new" class="input" type="number" inputmode="numeric" placeholder="0"></div>
    <div class="field"><label class="label">¿Agregaste dinero extra? (aporte, opcional)</label>
      <input id="u-aporte" class="input" type="number" inputmode="numeric" placeholder="0"></div>
    <div class="field"><label class="label">¿Sacaste dinero? (retiro, opcional)</label>
      <input id="u-retiro" class="input" type="number" inputmode="numeric" placeholder="0"></div>
    <div class="field"><label class="label">Nota del aporte o retiro (opcional)</label>
      <input id="u-nota" class="input" placeholder="Ej: aporte quincena, retiro para gastos"></div>
    <div class="field"><label class="label">Fecha</label><input id="u-date" class="input" type="date" value="${todayISO()}"></div>

    <div class="card mb-3" id="u-preview" style="background:var(--panel-2)">
      <div class="row between small"><span class="muted">Aporte extra</span><span id="pv-aporte" class="bold">$0</span></div>
      <div class="row between small mt-1"><span class="muted">Retiro</span><span id="pv-retiro" class="bold">$0</span></div>
      <div class="row between small mt-1"><span class="muted">Rendimiento (crecimiento)</span><span id="pv-rend" class="bold">$0</span></div>
    </div>
    <button id="u-save" class="btn btn-primary btn-block">Registrar</button>
    ${actualizaciones(acct).length ? `<button id="u-hist" type="button" class="btn btn-ghost btn-block mt-2">📋 Ver actualizaciones anteriores</button>` : ""}`, {
    onMount(b) {
      const newIn = b.querySelector("#u-new"), apIn = b.querySelector("#u-aporte"), retIn = b.querySelector("#u-retiro");
      const pvA = b.querySelector("#pv-aporte"), pvR = b.querySelector("#pv-rend"), pvRet = b.querySelector("#pv-retiro");
      [newIn, apIn, retIn].forEach((i) => moneyPreview(i));
      const calc = () => {
        const nuevo = +newIn.value || 0, aporte = Math.max(0, +apIn.value || 0), retiro = Math.abs(+retIn.value || 0);
        const rend = nuevo - anterior - aporte + retiro; // el retiro no es pérdida: se suma de vuelta
        pvA.textContent = fmt(aporte); pvRet.textContent = retiro ? "−" + fmt(retiro) : fmt(0);
        pvR.textContent = (rend >= 0 ? "+" : "−") + fmt(Math.abs(rend));
        pvR.style.color = rend >= 0 ? "var(--green)" : "var(--red)";
      };
      [newIn, apIn, retIn].forEach((i) => i.addEventListener("input", calc)); calc();
      const uh = b.querySelector("#u-hist"); if (uh) uh.onclick = () => openUpdatesModal(root, acctId);
      montarOpciones(b, () => {
        anterior = elegido(b, "u-prev") === "borrar" ? baseSinPrevio : saldoHoy;
        b.querySelector("#u-ant").textContent = fmt(anterior); calc();
      });

      submitOnce(b.querySelector("#u-save"), async () => {
        const nuevo = +newIn.value;
        if (!newIn.value || nuevo < 0) return toast("Escribe el nuevo saldo total", true);
        const aporte = Math.max(0, +apIn.value || 0), retiro = Math.abs(+retIn.value || 0);
        const date = b.querySelector("#u-date").value || todayISO();
        const nota = b.querySelector("#u-nota").value.trim();
        const rend = nuevo - anterior - aporte + retiro;
        const nuevosMovs = [], updId = uid();
        if (rend !== 0) nuevosMovs.push({ id: uid(), date, amount: rend, note: "Rendimiento", kind: "rendimiento", saldoTras: nuevo, updId });
        if (aporte > 0) nuevosMovs.push({ id: uid(), date, amount: aporte, note: nota || "Aporte", kind: "aporte", updId });
        if (retiro > 0) nuevosMovs.push({ id: uid(), date, amount: -retiro, note: nota || "Retiro", kind: "retiro", updId });
        const borrar = previo && elegido(b, "u-prev") === "borrar";
        const st = getState();
        setState({ accounts: st.accounts.map((a) => a.id === acctId
          ? { ...a, balance: nuevo, lastSaldoUpdate: date,
              movs: [...nuevosMovs, ...(a.movs || []).filter((m) => !(borrar && m.id === previo.id))] } : a) });
        persist(); closeModal(); renderAccounts(root);
        toast(`Saldo actualizado · rendimiento ${rend >= 0 ? "+" : "−"}${fmt(Math.abs(rend))}`);
      });
    },
  });
}

// ===================== MOVIMIENTOS MANUALES (sumar / restar con nota) =====================
// Ajustan SOLO el saldo de esta cuenta; NO son gastos ni ingresos (no tocan txs/incomes).
function movLabel(m) {
  if (m.kind === "rendimiento") return "Rendimiento";
  if (m.kind === "aporte") return m.note || "Aporte";
  if (m.kind === "retiro") return m.note || "Retiro";
  if (m.kind === "transfer") return m.note || "Transferencia";
  return m.note || ((+m.amount || 0) >= 0 ? "Suma" : "Resta");
}

// Transferencia entre dos cuentas: resta en origen, suma en destino, enlazadas por transferId.
// No toca gastos ni ingresos; solo mueve saldo entre tus cuentas.
function openTransferModal(root) {
  const s = getState();
  const accts = s.accounts || [];
  if (accts.length < 2) return;
  const opts = (sel) => accts.map((a) => `<option value="${escapeHtml(a.id)}" ${sel === a.id ? "selected" : ""}>${escapeHtml(a.name)}</option>`).join("");
  openModal("Transferir entre cuentas", `
    <div class="field"><label class="label">Desde</label><select id="t-from" class="input">${opts(accts[0].id)}</select></div>
    <div class="field"><label class="label">Hacia</label><select id="t-to" class="input">${opts(accts[1].id)}</select></div>
    <div class="field"><label class="label">Monto (COP)</label><input id="t-amt" class="input" type="number" inputmode="numeric" placeholder="0"></div>
    <div class="field"><label class="label">Nota (opcional)</label><input id="t-note" class="input" placeholder="Ej: traslado a ahorro"></div>
    <div class="field"><label class="label">Fecha</label><input id="t-date" class="input" type="date" value="${todayISO()}"></div>
    <button id="t-save" class="btn btn-primary btn-block">Transferir</button>`, {
    onMount(b) {
      moneyPreview(b.querySelector("#t-amt"));
      submitOnce(b.querySelector("#t-save"), async () => {
        const from = b.querySelector("#t-from").value, to = b.querySelector("#t-to").value;
        const amt = Math.abs(+b.querySelector("#t-amt").value || 0);
        if (!amt) return toast("Ingresa un monto", true);
        if (from === to) return toast("Elige dos cuentas distintas", true);
        const date = b.querySelector("#t-date").value || todayISO();
        const note = b.querySelector("#t-note").value.trim();
        const st = getState();
        const fromA = st.accounts.find((a) => a.id === from), toA = st.accounts.find((a) => a.id === to);
        const tid = uid(), extra = note ? " · " + note : "";
        const movOut = { id: uid(), date, amount: -amt, note: `→ ${toA.name}${extra}`, kind: "transfer", transferId: tid };
        const movIn = { id: uid(), date, amount: amt, note: `← ${fromA.name}${extra}`, kind: "transfer", transferId: tid };
        setState({ accounts: st.accounts.map((a) => {
          if (a.id === from) return { ...a, balance: (+a.balance || 0) - amt, movs: [movOut, ...(a.movs || [])] };
          if (a.id === to) return { ...a, balance: (+a.balance || 0) + amt, movs: [movIn, ...(a.movs || [])] };
          return a;
        }) });
        persist(); closeModal(); renderAccounts(root); toast(`Transferido ${fmt(amt)}`);
      });
    },
  });
}
function openMovsModal(root, acctId) {
  const s = getState();
  const acct = (s.accounts || []).find((a) => a.id === acctId);
  if (!acct) return;
  const movs = (acct.movs || []).slice().sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.id > a.id ? 1 : -1));
  const rend = rendTotal(acct);
  const ye = yieldEstimate(acct);

  const listHtml = movs.length
    ? movs.map((m) => {
        const pos = (+m.amount || 0) >= 0;
        const tag = m.kind === "rendimiento" ? " · rend." : m.kind === "aporte" ? " · aporte" : m.kind === "retiro" ? " · retiro" : m.kind === "transfer" ? " · transf." : "";
        return `<div class="tx-row">
          <div class="flex1"><div class="tx-desc">${escapeHtml(movLabel(m))}</div><div class="tx-meta">${fmtDate(m.date)}${tag}</div></div>
          <div class="tx-amt" style="color:${pos ? "var(--green)" : "var(--red)"}">${pos ? "+" : "−"}${fmt(Math.abs(m.amount))}</div>
          ${m.kind !== "transfer" ? `<button class="icon-btn" data-editmov="${m.id}" aria-label="Editar movimiento"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/></svg></button>` : ""}
          <button class="icon-btn" data-delmov="${m.id}" aria-label="Eliminar movimiento"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4h8v2m-9 0v14h10V6"/></svg></button>
        </div>`;
      }).join("")
    : `<div class="muted small">Sin movimientos aún. Registra una suma o resta arriba, o usa "Actualizar saldo".</div>`;

  openModal(`Movimientos · ${escapeHtml(acct.name)}`, `
    <div class="kpi mb-3" style="background:linear-gradient(135deg,#1d272c,#161e22)">
      <div class="k-label">Saldo actual</div><div class="k-val">${fmt(acct.balance)}</div>
      ${rend ? `<div class="tiny" style="color:var(--green);margin-top:4px">↑ ${fmt(rend)} en rendimientos${ye ? ` · ≈ ${(ye.ea * 100).toFixed(1)}% E.A.` : ""}</div>` : ""}
    </div>
    ${(() => { const rm = rendMensual(acct).slice().reverse(); return rm.length ? `<div class="card-title" style="margin:0 0 6px">Rendimiento por mes</div>
      <div class="mb-3">${rm.map((r) => `<div class="row between small" style="padding:5px 0;border-top:1px solid var(--line)">
        <span>${escapeHtml(monthLabel(r.mes))}${r.parcial ? ' <span class="tiny muted">(parcial)</span>' : r.enCurso ? ' <span class="tiny muted">(en curso)</span>' : ""}</span>
        <span style="text-align:right"><span style="color:${r.rend >= 0 ? "var(--green)" : "var(--red)"}">${r.rend >= 0 ? "+" : "−"}${fmt(Math.abs(r.rend))}</span> <span class="tiny muted">${pctTxt(r.pct)}${r.ea != null && !r.parcial && !r.enCurso ? ` · ≈ ${pctTxt(r.ea, 1)} E.A.` : ""}</span></span></div>`).join("")}</div>` : ""; })()}
    <button id="m-updbtn" class="btn btn-primary btn-block mb-2">📈 Actualizar saldo (rendimiento / aporte)</button>
    ${(() => { const n = actualizaciones(acct).length; return n ? `<button id="m-histupd" class="btn btn-ghost btn-block mb-3">📋 Ver actualizaciones (${n})</button>` : `<div class="mb-3"></div>`; })()}
    <p class="tiny muted mb-3">O registra un ajuste manual. Nada de esto afecta tus gastos ni ingresos.</p>

    <div class="field"><label class="label">Tipo</label>
      <div class="row gap-2"><button type="button" class="chip on flex1" data-tipo="suma">Sumar (+)</button>
        <button type="button" class="chip flex1" data-tipo="resta">Restar (−)</button></div></div>
    <div class="field"><label class="label">Monto (COP)</label><input id="m-amt" class="input" type="number" inputmode="numeric" placeholder="0"></div>
    <div class="field"><label class="label">Descripción (breve)</label><input id="m-note" class="input" placeholder="Ej: ajuste de saldo, traslado"></div>
    <div class="field"><label class="label">Fecha</label><input id="m-date" class="input" type="date" value="${todayISO()}"></div>
    <button id="m-save" class="btn btn-ghost btn-block mb-3">Registrar movimiento manual</button>

    <div class="card-title" style="margin:0 0 8px">Historial</div>
    <div id="m-list">${listHtml}</div>`, {
    onMount(b) {
      let tipo = "suma";
      moneyPreview(b.querySelector("#m-amt"));
      b.querySelector("#m-updbtn").onclick = () => openUpdateModal(root, acctId); // reemplaza el modal
      const hb = b.querySelector("#m-histupd"); if (hb) hb.onclick = () => openUpdatesModal(root, acctId);
      b.querySelectorAll("[data-tipo]").forEach((c) => c.onclick = () => {
        tipo = c.getAttribute("data-tipo");
        b.querySelectorAll("[data-tipo]").forEach((x) => x.classList.toggle("on", x === c));
      });

      submitOnce(b.querySelector("#m-save"), async () => {
        const amt = Math.abs(+b.querySelector("#m-amt").value || 0);
        if (!amt) return toast("Ingresa un monto", true);
        const note = b.querySelector("#m-note").value.trim();
        const date = b.querySelector("#m-date").value || todayISO();
        const signed = tipo === "resta" ? -amt : amt;
        const mov = { id: uid(), date, amount: signed, note, kind: tipo };
        const st = getState();
        setState({ accounts: st.accounts.map((a) => a.id === acctId
          ? { ...a, balance: (+a.balance || 0) + signed, movs: [mov, ...(a.movs || [])] } : a) });
        persist(); renderAccounts(root);
        toast(tipo === "resta" ? "Resta registrada" : "Suma registrada");
        openMovsModal(root, acctId); // refresca saldo e historial
      }, "Registrando…");

      b.querySelectorAll("[data-editmov]").forEach((btn) => btn.onclick = () => {
        openEditMovModal(root, acctId, btn.getAttribute("data-editmov")); // reemplaza el modal (sin closeModal: descuadra el historial)
      });
      b.querySelectorAll("[data-delmov]").forEach((btn) => btn.onclick = () => {
        const st = getState();
        const a = st.accounts.find((x) => x.id === acctId);
        const m = (a?.movs || []).find((x) => x.id === btn.getAttribute("data-delmov"));
        if (!m) return;
        if (m.kind === "transfer" && m.transferId) {
          // borra ambas patas de la transferencia (en las dos cuentas), revirtiendo sus saldos
          setState({ accounts: st.accounts.map((x) => {
            const legs = (x.movs || []).filter((y) => y.transferId === m.transferId);
            if (!legs.length) return x;
            const delta = legs.reduce((sm, y) => sm + (+y.amount || 0), 0);
            return { ...x, balance: (+x.balance || 0) - delta, movs: (x.movs || []).filter((y) => y.transferId !== m.transferId) };
          }) });
          persist(); renderAccounts(root); toast("Transferencia eliminada"); openMovsModal(root, acctId); return;
        }
        const revierte = m.kind !== "rendimiento" || (m.saldoTras != null && +a.balance === +m.saldoTras);
        setState({ accounts: st.accounts.map((x) => x.id === acctId
          ? { ...x, balance: revierte ? (+x.balance || 0) - (+m.amount || 0) : x.balance, movs: (x.movs || []).filter((y) => y.id !== m.id) } : x) });
        persist(); renderAccounts(root);
        toast("Movimiento eliminado"); openMovsModal(root, acctId);
      });
    },
  });
}

// Editar un movimiento propio de la cuenta (rendimiento, aporte, suma/resta). Las transferencias
// no se editan aquí (tienen dos patas). Corregir un rendimiento no cambia el saldo (el saldo es lo que
// dice el banco); corregir un aporte o una suma/resta sí mueve el saldo con la diferencia.
function openEditMovModal(root, acctId, movId) {
  const s = getState();
  const acct = (s.accounts || []).find((a) => a.id === acctId);
  const m = (acct?.movs || []).find((x) => x.id === movId);
  if (!m) return;
  openModal(`Editar movimiento · ${escapeHtml(acct.name)}`, `
    <div class="field"><label class="label">Monto (COP, negativo = resta)</label><input id="e-amt" class="input" type="number" inputmode="numeric" value="${+m.amount || 0}"></div>
    ${m.kind === "rendimiento" ? "" : `<div class="field"><label class="label">Descripción</label><input id="e-note" class="input" value="${escapeHtml(m.note || "")}"></div>`}
    <div class="field"><label class="label">Fecha</label><input id="e-date" class="input" type="date" value="${escapeHtml(m.date || todayISO())}"></div>
    <button id="e-save" class="btn btn-primary btn-block">Guardar</button>`, {
    onMount(b) {
      const amtIn = b.querySelector("#e-amt");
      moneyPreview(amtIn);
      const mueveSaldo = m.kind !== "rendimiento"; // el rendimiento sale del saldo real: corregirlo no cambia el saldo
      submitOnce(b.querySelector("#e-save"), async () => {
        const amount = +amtIn.value || 0;
        const date = b.querySelector("#e-date").value || m.date;
        const noteIn = b.querySelector("#e-note");
        const delta = amount - (+m.amount || 0);
        const st = getState();
        setState({ accounts: st.accounts.map((a) => {
          if (a.id !== acctId) return a;
          let movs;
          if (amount === 0) movs = (a.movs || []).filter((x) => x.id !== movId);
          else movs = (a.movs || []).map((x) => {
            if (x.id !== movId) return x;
            const nx = { ...x, amount, date };
            if (noteIn) nx.note = noteIn.value.trim();
            if (x.kind === "suma" || x.kind === "resta") nx.kind = amount < 0 ? "resta" : "suma";
            return nx;
          });
          return { ...a, movs, balance: mueveSaldo ? (+a.balance || 0) + delta : a.balance };
        }) });
        persist(); renderAccounts(root);
        toast(amount === 0 ? "Movimiento eliminado" : "Movimiento actualizado");
        openMovsModal(root, acctId);
      });
    },
  });
}

// ===================== LISTADO DE ACTUALIZACIONES DE SALDO =====================
// Cada "Actualizar saldo" deja uno o varios movimientos (rendimiento, aporte, retiro). Se agrupan por
// updId (registros nuevos) o, en los viejos, por fecha. El saldo antes/después se reconstruye desde el
// saldo actual hacia atrás, así refleja las correcciones posteriores.
const KINDS_UPD = ["rendimiento", "aporte", "retiro"];
export function actualizaciones(a) {
  const movs = (a.movs || []).filter((m) => m.date)
    .sort((x, y) => x.date.localeCompare(y.date) || (x.id > y.id ? 1 : -1));
  let saldo = (+a.balance || 0) - sum(movs, (m) => +m.amount || 0); // saldo antes del primer movimiento
  const grupos = [], porClave = new Map();
  movs.forEach((m) => {
    const antes = saldo;
    saldo += +m.amount || 0;
    if (!KINDS_UPD.includes(m.kind)) return;
    const clave = m.updId || "f:" + m.date;
    let g = porClave.get(clave);
    if (!g) { g = { date: m.date, antes, despues: saldo, rend: 0, aporte: 0, retiro: 0, notas: [] }; porClave.set(clave, g); grupos.push(g); }
    g.despues = saldo;
    if (m.kind === "rendimiento") g.rend += +m.amount || 0;
    if (m.kind === "aporte") g.aporte += +m.amount || 0;
    if (m.kind === "retiro") g.retiro += +m.amount || 0;
    if (m.kind !== "rendimiento" && m.note && !["Aporte", "Retiro"].includes(m.note)) g.notas.push(m.note);
  });
  return grupos.reverse(); // más reciente primero
}

function openUpdatesModal(root, acctId) {
  const acct = (getState().accounts || []).find((a) => a.id === acctId);
  if (!acct) return;
  const lista = actualizaciones(acct);
  const signo = (v) => `${v >= 0 ? "+" : "−"}${fmt(Math.abs(v))}`;
  const filas = lista.map((g) => {
    const pct = g.antes > 0 && g.rend ? ` <span class="tiny muted">(${pctTxt(g.rend / g.antes)})</span>` : "";
    return `<div style="padding:8px 0;border-top:1px solid var(--line)">
      <div class="row between small"><span class="bold">${fmtDate(g.date)}</span><span>${fmt(g.antes)} → <b>${fmt(g.despues)}</b></span></div>
      <div class="tiny mt-1" style="display:flex;flex-wrap:wrap;gap:4px 12px">
        ${g.rend ? `<span>Rendimiento <span style="color:${g.rend >= 0 ? "var(--green)" : "var(--red)"}">${signo(g.rend)}</span>${pct}</span>` : ""}
        ${g.aporte ? `<span>Aporte <span style="color:var(--green)">${signo(g.aporte)}</span></span>` : ""}
        ${g.retiro ? `<span>Retiro <span style="color:var(--red)">${signo(g.retiro)}</span></span>` : ""}
      </div>
      ${g.notas.length ? `<div class="tiny muted">${escapeHtml(g.notas.join(" · "))}</div>` : ""}
    </div>`;
  }).join("");
  openModal(`Actualizaciones · ${escapeHtml(acct.name)}`, `
    <p class="tiny muted mb-2">Cada vez que usaste "Actualizar saldo": saldo antes → después y en qué se fue la diferencia.</p>
    ${filas || `<div class="muted small">Aún no hay actualizaciones.</div>`}
    <button id="up-back" class="btn btn-ghost btn-block mt-3">← Volver a movimientos</button>`, {
    onMount(b) { b.querySelector("#up-back").onclick = () => openMovsModal(root, acctId); },
  });
}
