#!/usr/bin/env node
// End-to-end UI test for the dev-maestro chat drawer embedded in Habblaud.
//
// Drives the real Habblaud UI (and, through its /api/maestro proxy, the real dev-maestro Hub and worker) like a user:
// opens the drawer, creates a session tab, and runs the flows (chat message, file creation, plan, "oi" after tasks, late
// plan cancellation + reload, Michel's existing session, a session with real executor steps), asserting the Cursor-style
// chat: no permanent "Finished runs" box, no percentages, inline steps anchored to their task. It fails on any
// console error, page error or HTTP >= 400 response.
//
// Usage:  npm run test:e2e:maestro
// Env:
//   HABBLAUD_URL          Habblaud base URL (default http://127.0.0.1:4747/)
//   MAESTRO_AGENT         agent id to select (default dev-maestro)
//   MAESTRO_ROOT          dev-maestro checkout on this host (default /mnt/storage/projects/dev-maestro)
//   MAESTRO_HUB_URL       Hub API used only for cleanup (cancel this run's open tasks; default http://127.0.0.1:8080)
//   E2E_LOCALE            browser locale (default pt-BR, the owner's UI language)
//   E2E_CHROME            Chrome/Chromium executable (default /usr/bin/google-chrome, else the playwright-core build)
//   E2E_SHOTS_DIR         when set, screenshots are saved there
//   E2E_FLOWS             comma list of flows to run: chat,file,plan,order,late,existing,steps,download (default all; order/late need the earlier flows)
//   E2E_EXISTING_SESSION  existing session re-checked by the "existing" flow (default chs_8a8e6ce06e4e41bf9c756087475ffb22)
//   E2E_TIMEOUT_MS        per-flow completion timeout (default 300000)
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const BASE_URL = process.env.HABBLAUD_URL || 'http://127.0.0.1:4747/';
const AGENT = process.env.MAESTRO_AGENT || 'dev-maestro';
const MAESTRO_ROOT = process.env.MAESTRO_ROOT || '/mnt/storage/projects/dev-maestro';
const HUB_URL = (process.env.MAESTRO_HUB_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const LOCALE = process.env.E2E_LOCALE || 'pt-BR';
const SHOTS = process.env.E2E_SHOTS_DIR || '';
const EXISTING_SESSION = process.env.E2E_EXISTING_SESSION || 'chs_8a8e6ce06e4e41bf9c756087475ffb22';
const FLOWS = new Set((process.env.E2E_FLOWS || 'chat,file,plan,order,late,existing,steps,download').split(',').map((s) => s.trim()).filter(Boolean));
const FLOW_TIMEOUT = Number(process.env.E2E_TIMEOUT_MS || 300_000);
const CHROME = process.env.E2E_CHROME || (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);

const TEST_FILE_REL = 'tmp/e2e-ui-test-file.txt';
const TEST_FILE_CONTENT = 'e2e-ui-ok';
const TEST_FILE = join(MAESTRO_ROOT, TEST_FILE_REL);
const DL_FILE_REL = 'tmp/e2e-download-test.txt';
const DL_FILE_CONTENT = 'e2e-download-ok';
const DL_FILE = join(MAESTRO_ROOT, DL_FILE_REL);
const PLAN_DIR = join(MAESTRO_ROOT, 'workspaces', AGENT, 'plans');
const PLAN_REQUEST = 'plano: faça um plano curto em 3 passos para adicionar um script de healthcheck em tmp/, sem executar nada ainda. Escreva caminhos de arquivo e comandos entre crases nos passos.';
const BUSY_TEXT = /trabalhando|working/i;
const OPEN_TASK_STATUSES = ['queued', 'working', 'verifying', 'waiting', 'waiting_input', 'running'];

// ------------------------------------------------------------------ result bookkeeping

const results = [];
let currentFlow = 'setup';
function check(name, ok, detail = '') {
  results.push({ flow: currentFlow, name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${currentFlow}] ${name}${detail ? ' - ' + detail : ''}`);
  return !!ok;
}
async function step(name, fn) {
  try {
    return await fn();
  } catch (err) {
    check(name, false, String(err?.message || err).split('\n')[0]);
    if (globalThis.__e2ePage) await shot(globalThis.__e2ePage, 'fail-' + name.replace(/\W+/g, '-'));
    return undefined;
  }
}

let shotIndex = 0;
async function shot(page, label) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const file = join(SHOTS, `${String(++shotIndex).padStart(2, '0')}-${label}.png`);
  await page.screenshot({ path: file, fullPage: false }).catch(() => {});
}

// ------------------------------------------------------------------ helpers

const rectsOverlap = (a, b) => !!a && !!b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Visible part of each tab (its box clipped to the scrollable strip) and the "+" button box. */
async function tabLayout(page) {
  return page.evaluate(() => {
    const box = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    const strip = document.querySelector('.maestro-tabs');
    const add = document.querySelector('.maestro-tab-add');
    const s = strip ? box(strip) : null;
    const tabs = [...document.querySelectorAll('.maestro-tab')].map((el) => {
      const r = box(el);
      if (!s) return { ...r, text: el.textContent };
      const x1 = Math.max(r.x, s.x);
      const x2 = Math.min(r.x + r.width, s.x + s.width);
      return { x: x1, y: r.y, width: Math.max(0, x2 - x1), height: r.height, text: el.textContent };
    });
    return { strip: s, add: add ? box(add) : null, tabs: tabs.filter((t) => t.width > 0) };
  });
}

async function activeTabText(page) {
  return ((await page.locator('.maestro-tab.is-active').first().textContent().catch(() => '')) || '').trim();
}

async function statusText(page) {
  return ((await page.locator('.maestro-status').textContent().catch(() => '')) || '').trim();
}

/** Sends a message through the composer exactly like a user (type + Enter). */
async function sendMessage(page, text) {
  const input = page.locator('.maestro-input');
  await input.click();
  await input.fill(text);
  await input.press('Enter');
}

/** Waits until the drawer finished the send (Send enabled again, no pending bubble, no "working" status). */
async function waitIdle(page, timeout = FLOW_TIMEOUT) {
  await page.waitForFunction(
    (busyRe) => {
      const btn = document.querySelector('.maestro-composer .maestro-btn--primary');
      const status = document.querySelector('.maestro-status');
      const busy = status && !status.hidden && new RegExp(busyRe, 'i').test(status.textContent || '');
      return btn && !btn.disabled && !busy && !document.querySelector('.maestro-msg.is-pending');
    },
    BUSY_TEXT.source,
    { timeout, polling: 500 },
  );
}

/** Children of the message log in DOM order. */
async function logRows(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('.maestro-messages > *')].map((el) => ({
      kind: el.classList.contains('maestro-turn--user')
        ? 'user'
        : el.classList.contains('maestro-turn--agent')
          ? 'agent'
          : el.classList.contains('maestro-feed')
            ? 'feed'
            : el.classList.contains('maestro-activity')
              ? 'activity'
              : el.className,
      text: (el.textContent || '').trim(),
      plan: !!el.querySelector('.maestro-plan'),
    })),
  );
}

/** The user turn renders above the reply that answers it (and above its own task's technical lines). */
async function checkUserBeforeReply(page, text, label) {
  const rows = await logRows(page);
  const userIdx = rows.findLastIndex((r) => r.kind === 'user' && r.text.includes(text));
  const replyIdx = rows.findLastIndex((r) => r.kind === 'agent');
  const firstTechAfterSend = rows.findIndex((r, i) => r.kind === 'feed' && i > userIdx);
  check(`${label}: user message persisted in history`, userIdx >= 0);
  check(`${label}: agent reply rendered below the user message`, userIdx >= 0 && replyIdx > userIdx, `user=${userIdx} reply=${replyIdx}`);
  check(`${label}: user message not below its task's technical lines`, userIdx >= 0 && (firstTechAfterSend < 0 || firstTechAfterSend > userIdx));
}

/** Open state of a <details> found by selector (null when absent). */
async function detailsOpen(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    return el ? el.open === true : null;
  }, selector);
}

/** Message-log checks: "oi" + its reply are the very last rows; no feed, run indicator or runs box below "oi". */
async function checkOiAtBottom(page, label) {
  const rows = await logRows(page);
  const oiIdx = rows.findLastIndex((r) => r.kind === 'user' && r.text.endsWith('oi'));
  const tail = rows.slice(oiIdx).map((r) => r.kind);
  check(label + ': "oi" and its reply are the last rows (nothing below)', oiIdx >= 0 && tail.length === 2 && tail[0] === 'user' && tail[1] === 'agent', tail.join(','));
  const below = await page.evaluate(() => {
    const rowsEl = [...document.querySelectorAll('.maestro-messages > *')];
    const oi = rowsEl.findLastIndex((el) => el.classList.contains('maestro-turn--user') && (el.textContent || '').trim().endsWith('oi'));
    if (oi < 0) return -1;
    return rowsEl.slice(oi + 1).filter((el) => el.matches('.maestro-feed, .maestro-activity, .maestro-tech, .maestro-executions') || el.querySelector('.maestro-feed, .maestro-step, .maestro-tech')).length;
  });
  check(label + ': zero feed/step/run elements below "oi"', below === 0, 'below=' + below);
}

/** Cursor-style chat hygiene: no permanent runs box, no progress bars or percentages, no raw Hub event names. */
async function checkCleanChat(page, label) {
  const info = await page.evaluate(() => {
    const drawer = document.querySelector('.maestro-drawer');
    const log = document.querySelector('.maestro-messages');
    const clone = log ? log.cloneNode(true) : null;
    if (clone) clone.querySelectorAll('.maestro-plan-content, .maestro-step-body, .maestro-md-pre').forEach((el) => el.remove());
    const text = clone ? clone.textContent || '' : '';
    return {
      runsBox: drawer ? drawer.querySelectorAll('.maestro-finished, .maestro-executions, .maestro-execution').length : -1,
      runsText: /Execuções concluídas|Finished runs|Ejecuciones finalizadas|Exécutions terminées/i.test(drawer ? drawer.textContent || '' : ''),
      progress: drawer ? drawer.querySelectorAll('progress, [role="progressbar"], .maestro-progress').length : -1,
      percent: (text.match(/\d+\s?%/g) || []).slice(0, 3),
      raw: (text.match(/task\.status_changed|orchestrator\.(stage|failure|executor)|executor\.(action|message)|Task claimed|Na fila:/g) || []).slice(0, 3),
      activity: document.querySelectorAll('.maestro-activity').length,
    };
  });
  check(label + ': no "Execuções concluídas"/"Finished runs" box in the DOM', info.runsBox === 0 && !info.runsText, 'boxes=' + info.runsBox + ' text=' + info.runsText);
  check(label + ': zero progress bars', info.progress === 0, 'bars=' + info.progress);
  check(label + ': zero percentages in the chat', info.percent.length === 0, info.percent.join(' '));
  check(label + ': no raw Hub event names / plumbing as visible labels', info.raw.length === 0, info.raw.join(' '));
  return info;
}

/** Plan card of the session's plan task: cancelled badge, no active approve/adjust buttons. */
async function checkPlanCancelled(page, label) {
  const plan = page.locator('.maestro-plan').last();
  const state = await plan.getAttribute('data-plan-state').catch(() => null);
  check(label + ': plan card shows cancelled state', state === 'cancelled', 'state=' + state);
  const badge = ((await plan.locator('.maestro-plan-status').textContent().catch(() => '')) || '').trim();
  check(label + ': plan card badge reads "Cancelado"', /^(Cancelado|Cancelled|Cancelada|Annulé)$/.test(badge), badge);
  const buttons = await plan.getByRole('button', { name: /^(Aprovar e executar|Approve and run|Ajustar|Adjust)$/ }).count();
  check(label + ': no active "Aprovar e executar"/"Ajustar" buttons on the cancelled plan', buttons === 0, 'buttons=' + buttons);
}

/** Opens the drawer on a given session tab (after a page reload). */
async function openDrawerOnSession(page, id) {
  const maestroBtn = page.locator('.ui-btn-maestro');
  await maestroBtn.waitFor({ state: 'visible', timeout: 30_000 });
  if (!(await page.locator('.maestro-drawer').isVisible().catch(() => false))) await maestroBtn.click();
  await page.locator('.maestro-drawer').waitFor({ state: 'visible' });
  await page.locator('.maestro-select option[value="' + AGENT + '"]').waitFor({ state: 'attached', timeout: 30_000 });
  if ((await page.inputValue('.maestro-select')) !== AGENT) await page.selectOption('.maestro-select', AGENT);
  const tab = page.locator('.maestro-tab[data-session-id="' + id + '"]');
  await tab.waitFor({ timeout: 30_000 });
  await tab.click();
  await page.waitForFunction((sid) => {
    const t = document.querySelector('.maestro-tab.is-active');
    return !!t && t.getAttribute('data-session-id') === sid && !document.querySelector('.maestro-status:not([hidden])')?.textContent?.match(/Carregando|Loading/);
  }, id, { timeout: 30_000 });
  await page.locator('.maestro-turn').first().waitFor({ timeout: 30_000 });
}

async function hubJson(path, init) {
  const res = await fetch(HUB_URL + path, { ...init, headers: { accept: 'application/json', ...((init && init.headers) || {}) } });
  if (!res.ok) throw new Error(`${(init && init.method) || 'GET'} ${path} -> ${res.status}`);
  return res.json();
}

/** Cancels the still-open tasks of this run's session so a stale test plan never blocks later runs. */
async function cancelOpenTasks(sessionId) {
  if (!sessionId) return [];
  const history = await hubJson(`/api/v1/agents/${encodeURIComponent(AGENT)}/panel-chat/history?limit=200&sessionId=${encodeURIComponent(sessionId)}`);
  const ids = [...new Set((history.messages || []).map((m) => m.taskId).filter(Boolean))];
  const cancelled = [];
  for (const id of ids) {
    const task = await hubJson(`/api/v1/tasks/${encodeURIComponent(id)}`).catch(() => null);
    if (!task || !OPEN_TASK_STATUSES.includes(String(task.status))) continue;
    await hubJson(`/api/v1/tasks/${encodeURIComponent(id)}/cancel?reason=e2e-ui-cleanup`, { method: 'POST' }).catch(() => null);
    cancelled.push(id);
  }
  return cancelled;
}

/** Removes only the plan files this run generated (new files under the agent's plans folder). */
function removeNewPlanFiles(before) {
  if (!existsSync(PLAN_DIR)) return [];
  const root = resolve(PLAN_DIR) + '/';
  const removed = [];
  for (const name of readdirSync(PLAN_DIR)) {
    if (before.has(name) || !/healthcheck|plano-curto/i.test(name)) continue;
    const full = resolve(PLAN_DIR, name);
    if (!full.startsWith(root)) continue;
    rmSync(full, { force: true });
    removed.push(name);
  }
  return removed;
}

// ------------------------------------------------------------------ main

async function main() {
  const browser = await chromium.launch({ headless: true, executablePath: CHROME, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: LOCALE });
  const page = await context.newPage();
  globalThis.__e2ePage = page;

  const consoleErrors = [];
  const pageErrors = [];
  const httpErrors = [];
  let sessionId = '';
  let downloadSession = '';
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String((err && err.message) || err)));
  page.on('response', async (res) => {
    if (res.status() >= 400) httpErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`);
    if (res.request().method() === 'POST' && /\/panel-chat\/sessions$/.test(new URL(res.url()).pathname)) {
      const body = await res.json().catch(() => null);
      if (body && body.sessionId) sessionId = body.sessionId;
    }
  });

  const plansBefore = new Set(existsSync(PLAN_DIR) ? readdirSync(PLAN_DIR) : []);
  rmSync(TEST_FILE, { force: true });
  rmSync(DL_FILE, { force: true });

  try {
    // ---------------------------------------------------------------- setup + layout
    currentFlow = 'setup';
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
    const notNow = page.getByRole('button', { name: /^(Not now|Agora não|Ahora no|Pas maintenant)$/ });
    if (await notNow.first().waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
      await notNow.first().click();
      check('launch modal dismissed', true);
    }
    const maestroBtn = page.locator('.ui-btn-maestro');
    await maestroBtn.waitFor({ state: 'visible', timeout: 30_000 });
    await maestroBtn.click();
    await page.locator('.maestro-drawer').waitFor({ state: 'visible' });
    await page.locator(`.maestro-select option[value="${AGENT}"]`).waitFor({ state: 'attached', timeout: 30_000 });
    await page.selectOption('.maestro-select', AGENT);
    await page.locator('.maestro-tab').first().waitFor({ timeout: 30_000 });
    check('drawer opened and agent selected', (await page.inputValue('.maestro-select')) === AGENT);

    const tabsBefore = await page.locator('.maestro-tab').count();
    await page.locator('.maestro-tab-add').click();
    await page.waitForFunction((n) => document.querySelectorAll('.maestro-tab').length > n, tabsBefore, { timeout: 30_000 });
    await page.waitForFunction(() => {
      const first = document.querySelector('.maestro-tab');
      return !!first && first.classList.contains('is-active');
    }, null, { timeout: 30_000 });
    check('new session tab created and active', !!sessionId, sessionId);

    const layout = await tabLayout(page);
    const overlapping = layout.tabs.filter((t) => rectsOverlap(t, layout.add));
    check('"+" button does not overlap any tab', !!layout.add && overlapping.length === 0, overlapping.map((t) => t.text).join(', '));
    check('"+" button sits outside the scrollable tab strip', !!layout.strip && !!layout.add && layout.add.x >= layout.strip.x + layout.strip.width - 0.5);
    if (LOCALE.startsWith('pt')) {
      check('composer placeholder localized (pt-BR)', (await page.locator('.maestro-input').getAttribute('placeholder')) === 'Mensagem para o agente');
      check('Send button localized (pt-BR)', ((await page.locator('.maestro-composer .maestro-btn--primary').textContent()) || '').trim() === 'Enviar');
      check('empty state localized (pt-BR)', ((await page.locator('.maestro-empty').textContent().catch(() => '')) || '').includes('Sem mensagens'));
    }
    await shot(page, 'new-tab');

    // ---------------------------------------------------------------- flow 1: chat message
    if (FLOWS.has('chat')) {
      currentFlow = 'chat';
      await step('chat flow', async () => {
        const text = 'Responda em uma frase curta: qual é o nome deste projeto? Não execute nada.';
        const titleBefore = await activeTabText(page);
        await sendMessage(page, text);
        await page.locator('.maestro-turn--user', { hasText: text }).first().waitFor({ timeout: 3000 });
        check('optimistic user message appears immediately', true);
        const titleChanged = await page
          .waitForFunction((t) => ((document.querySelector('.maestro-tab.is-active') || {}).textContent || '').trim() !== t, titleBefore, { timeout: 3000 })
          .then(() => true, () => false);
        const titleAfter = await activeTabText(page);
        check('tab title updates without reload', titleChanged && text.startsWith(titleAfter.replace(/\.\.\.$/, '')), `"${titleBefore}" -> "${titleAfter}"`);
        await shot(page, 'chat-sent');
        await waitIdle(page);
        await page.locator('.maestro-turn--agent').last().waitFor({ timeout: 120_000 });
        await checkUserBeforeReply(page, text, 'chat');
        check('no plan card on a plain chat reply', (await page.locator('.maestro-plan').count()) === 0);
        const noActivity = await page.waitForFunction(() => !document.querySelector('.maestro-activity'), null, { timeout: 20_000 }).then(() => true, () => false);
        check('no run indicator once the task is no longer running', noActivity);
        await checkCleanChat(page, 'chat');
        await shot(page, 'chat-reply');
      });
    }

    // ---------------------------------------------------------------- flow 2: file creation
    if (FLOWS.has('file')) {
      currentFlow = 'file';
      await step('file flow', async () => {
        const text = `Crie o arquivo ${TEST_FILE_REL} com o conteúdo ${TEST_FILE_CONTENT} (apenas essa linha). Não altere mais nada.`;
        const agentTurns = await page.locator('.maestro-turn--agent').count();
        await sendMessage(page, text);
        await page.locator('.maestro-turn--user', { hasText: text }).first().waitFor({ timeout: 3000 });
        check('optimistic user message appears immediately', true);
        await waitIdle(page);
        await page.waitForFunction((n) => document.querySelectorAll('.maestro-turn--agent').length > n, agentTurns, { timeout: 180_000 });
        await checkUserBeforeReply(page, TEST_FILE_REL, 'file');
        const deadline = Date.now() + 60_000;
        while (!existsSync(TEST_FILE) && Date.now() < deadline) await page.waitForTimeout(1000);
        const content = existsSync(TEST_FILE) ? readFileSync(TEST_FILE, 'utf8').trim() : null;
        check('file created on disk with the expected content', content === TEST_FILE_CONTENT, `content=${JSON.stringify(content)}`);
        check('no plan card on the file task', (await page.locator('.maestro-plan').count()) === 0);
        const noActivity = await page.waitForFunction(() => !document.querySelector('.maestro-activity'), null, { timeout: 20_000 }).then(() => true, () => false);
        check('no run indicator once the file task finished', noActivity);
        const stepLabels = (await page.locator('.maestro-step .maestro-step-text').allTextContents()).map((s) => s.trim());
        check('step lines (if any) read like Cursor (verb + target), never raw event names', stepLabels.every((s) => /^(Lendo|Leu|Explorando|Explorou|Editando|Editou|Criando|Criou|Executando|Executou|Pesquisando|Pesquisou|Processando|Processou|Falhou:)s/.test(s)), stepLabels.length + ' steps' + (stepLabels[0] ? ', e.g. ' + stepLabels[0] : ''));
        await checkCleanChat(page, 'file');
        await shot(page, 'file-done');
      });
    }

    // ---------------------------------------------------------------- flow 3: plan
    if (FLOWS.has('plan')) {
      currentFlow = 'plan';
      await step('plan flow', async () => {
        await sendMessage(page, PLAN_REQUEST);
        await page.locator('.maestro-turn--user', { hasText: 'plano: faça um plano curto' }).first().waitFor({ timeout: 3000 });
        check('optimistic user message appears immediately', true);
        await waitIdle(page);
        const plan = page.locator('.maestro-plan');
        check('plan card rendered', await plan.first().waitFor({ timeout: 60_000 }).then(() => true, () => false));
        // A plan waits for approval: the drawer must not stay in the busy "working" state.
        const notBusy = await page
          .waitForFunction((re) => {
            const status = document.querySelector('.maestro-status');
            return !status || status.hidden || !new RegExp(re, 'i').test(status.textContent || '');
          }, BUSY_TEXT.source, { timeout: 30_000 })
          .then(() => true, () => false);
        check('chat is not stuck in working state', notBusy, await statusText(page));
        const cards = await plan.count();
        check('exactly one plan card in the session', cards === 1, `cards=${cards}`);
        const bogus = (await logRows(page)).filter((r) => r.plan && r.kind !== 'agent');
        check('no plan card on non-plan rows', bogus.length === 0);
        const steps = (await plan.first().locator('.maestro-steps li').allTextContents()).map((s) => s.trim());
        check('plan card lists steps', steps.length >= 2, `${steps.length} steps`);
        check('plan steps are not duplicated', new Set(steps).size === steps.length);
        check('plan steps render inline code (.maestro-plan li code)', (await page.locator('.maestro-plan li code').count()) > 0, 'code=' + (await page.locator('.maestro-plan li code').count()));
        // A step the Hub cut at its length limit can end inside a code span; only complete steps must have no literal backticks.
        check('plan step text has no literal backticks', steps.every((s) => !s.includes('`') || /(\.\.\.|…)$/.test(s)), steps.find((s) => s.includes('`')) || '');
        const bubbleText = (await plan.first().locator('xpath=ancestor::div[contains(@class,"maestro-msg")][1]').textContent()) || '';
        const firstStep = steps[0] || '';
        const repeats = firstStep ? bubbleText.split(firstStep).length - 1 : 0;
        check('plan text appears once in the bubble', firstStep !== '' && repeats === 1, `repeats=${repeats}`);
        const approve = plan.first().getByRole('button', { name: /^(Aprovar e executar|Approve and run)$/ });
        const adjust = plan.first().getByRole('button', { name: /^(Ajustar|Adjust)$/ });
        check('approve and adjust controls present', (await approve.count()) === 1 && (await adjust.count()) === 1);
        check('plan card state is approvable while awaiting approval', (await plan.first().getAttribute('data-plan-state')) === 'approvable');
        await checkCleanChat(page, 'plan');
        await shot(page, 'plan-card');
        const view = plan.first().locator('.maestro-plan-view');
        check('"Ver plano" button present', (await view.count()) === 1);
        await view.click();
        const content = page.locator('.maestro-plan .maestro-plan-content').first();
        await content.waitFor({ timeout: 15_000 });
        const md = ((await content.textContent()) || '').trim();
        check('plan markdown loads in the card', md.length > 40, `${md.length} chars`);
        check('plan markdown is rendered (no raw heading markers)', !/^#{1,6}\s/m.test(md));
        check('view button toggles to hide', /Ocultar plano|Hide plan/.test((await page.locator('.maestro-plan .maestro-plan-view').first().textContent()) || ''));
        await content.evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await shot(page, 'plan-content');
      });
    }

    // ---------------------------------------------------------------- flow 4: simple "oi" after task runs (Cursor-style bubbles only)
    if (FLOWS.has('order')) {
      currentFlow = 'order';
      await step('order flow', async () => {
        await checkCleanChat(page, 'before "oi"');
        // An expandable line the user opened must stay open across the re-renders a send causes.
        const firstStep = page.locator('details.maestro-step').first();
        let openKey = '';
        if ((await firstStep.count()) > 0) {
          await firstStep.locator('> summary').click();
          openKey = (await firstStep.getAttribute('data-open-key')) || '';
        }
        const agentTurns = await page.locator('.maestro-turn--agent').count();
        await sendMessage(page, 'oi');
        await page.locator('.maestro-turn--user', { hasText: /^.*oi$/ }).last().waitFor({ timeout: 3000 });
        check('optimistic user message appears immediately', true);
        const optimistic = await logRows(page);
        const optIdx = optimistic.findLastIndex((r) => r.kind === 'user' && r.text.endsWith('oi'));
        check('pending "oi" renders at the bottom (no feed below it)', optIdx >= 0 && optimistic.slice(optIdx + 1).every((r) => r.kind !== 'feed' && r.kind !== 'activity'), 'idx=' + optIdx);
        await waitIdle(page);
        await page.waitForFunction((n) => document.querySelectorAll('.maestro-turn--agent').length > n, agentTurns, { timeout: 180_000 });
        await page.waitForFunction(() => !document.querySelector('.maestro-msg.is-pending'), null, { timeout: 15_000 });
        const rows = await logRows(page);
        const oiIdx = rows.findLastIndex((r) => r.kind === 'user' && r.text.endsWith('oi'));
        check('simple chat "oi": user bubble directly followed by the agent bubble', oiIdx >= 0 && rows[oiIdx + 1] && rows[oiIdx + 1].kind === 'agent', rows.slice(oiIdx).map((r) => r.kind).join(','));
        check('simple chat "oi": zero execution steps / feed / run box for this turn', rows.slice(oiIdx).every((r) => r.kind === 'user' || r.kind === 'agent'), rows.slice(oiIdx).map((r) => r.kind).join(','));
        await checkOiAtBottom(page, 'live after "oi"');
        if (openKey) check('opened step stays open after sending "oi" (re-renders)', (await detailsOpen(page, 'details[data-open-key="' + openKey + '"]')) === true, openKey);
        await checkCleanChat(page, 'after "oi"');
        await page.locator('.maestro-messages').evaluate((el) => (el.scrollTop = el.scrollHeight));
        await shot(page, 'order-oi-bottom');
      });
    }

    // ---------------------------------------------------------------- flow 5: late cancellation of the plan task, then reload
    if (FLOWS.has('late')) {
      currentFlow = 'late';
      await step('late flow', async () => {
        // Michel's scenario: the plan task is cancelled AFTER "oi"; its late events must stay with the plan turn.
        const cancelled = await cancelOpenTasks(sessionId);
        check('earlier plan task cancelled after "oi"', cancelled.length >= 1, cancelled.join(' '));
        const liveCancelled = await page
          .waitForFunction(() => [...document.querySelectorAll('.maestro-plan')].pop()?.getAttribute('data-plan-state') === 'cancelled', null, { timeout: 30_000, polling: 500 })
          .then(() => true, () => false);
        check('live: plan card switches to cancelled without a reload', liveCancelled);
        await checkPlanCancelled(page, 'live');
        const anchored = async (label) => {
          const pos = await page.evaluate(() => {
            const rowsEl = [...document.querySelectorAll('.maestro-messages > *')];
            const planRow = rowsEl.findIndex((el) => el.querySelector('.maestro-plan'));
            const outcome = rowsEl.findIndex((el) => el.querySelector('.maestro-outcome.is-cancelled'));
            const oi = rowsEl.findLastIndex((el) => el.classList.contains('maestro-turn--user') && (el.textContent || '').trim().endsWith('oi'));
            return { planRow, outcome, oi };
          });
          check(label + ': "Cancelado" outcome line sits in the plan turn (after the plan card, above "oi")', pos.outcome > pos.planRow && pos.outcome < pos.oi, JSON.stringify(pos));
        };
        await anchored('live');
        await checkOiAtBottom(page, 'live after late cancellation');
        await checkCleanChat(page, 'live after late cancellation');
        await page.locator('.maestro-messages').evaluate((el) => (el.scrollTop = el.scrollHeight));
        await shot(page, 'late-cancel-live');
        await page.reload({ waitUntil: 'domcontentloaded' });
        await openDrawerOnSession(page, sessionId);
        await checkOiAtBottom(page, 'after reload');
        await checkPlanCancelled(page, 'after reload');
        await anchored('after reload');
        await checkCleanChat(page, 'after reload');
        const history = await hubJson('/api/v1/agents/' + encodeURIComponent(AGENT) + '/panel-chat/history?limit=200&sessionId=' + encodeURIComponent(sessionId));
        const oiAt = Math.max(...(history.messages || []).filter((m) => m.role === 'user' && String(m.content).trim() === 'oi').map((m) => m.createdAt));
        const late = (history.messages || []).filter((m) => m.timelineEvent && m.createdAt > oiAt);
        check('Hub history really has task events newer than "oi"', late.length > 0, 'late events=' + late.length);
        await page.locator('.maestro-plan').last().evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await shot(page, 'final-plan-cancelled');
        await page.locator('.maestro-messages').evaluate((el) => (el.scrollTop = el.scrollHeight));
        await shot(page, 'final-oi-bottom');
      });
    }

    // ---------------------------------------------------------------- flow 6: the existing session from Michel's screenshot
    if (FLOWS.has('existing') && EXISTING_SESSION) {
      currentFlow = 'existing';
      await step('existing flow', async () => {
        await openDrawerOnSession(page, EXISTING_SESSION);
        await checkOiAtBottom(page, EXISTING_SESSION);
        await checkCleanChat(page, EXISTING_SESSION);
        await checkPlanCancelled(page, EXISTING_SESSION);
        const has70 = await page.evaluate(() => (document.querySelector('.maestro-drawer')?.textContent || '').includes('70%'));
        check(EXISTING_SESSION + ': no "70%" anywhere in the drawer', !has70);
        await page.locator('.maestro-plan').last().evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await shot(page, 'existing-plan-cancelled');
        await page.locator('.maestro-messages').evaluate((el) => (el.scrollTop = el.scrollHeight));
        await shot(page, 'existing-session');
      });
    }

    // ---------------------------------------------------------------- flow 7: a historical session with real executor steps
    if (FLOWS.has('steps')) {
      currentFlow = 'steps';
      await step('steps flow', async () => {
        const list = await hubJson('/api/v1/agents/' + encodeURIComponent(AGENT) + '/panel-chat/sessions');
        const sessions = Array.isArray(list) ? list : list.items || [];
        let stepsSession = '';
        for (const s of sessions) {
          const hist = await hubJson('/api/v1/agents/' + encodeURIComponent(AGENT) + '/panel-chat/history?limit=200&sessionId=' + encodeURIComponent(s.sessionId)).catch(() => null);
          if (hist && (hist.messages || []).some((m) => m.taskEventName === 'executor.action')) {
            stepsSession = s.sessionId;
            break;
          }
        }
        check('found a session with executor steps', !!stepsSession, stepsSession);
        if (!stepsSession) return;
        await openDrawerOnSession(page, stepsSession);
        const labels = (await page.locator('.maestro-step .maestro-step-text').allTextContents()).map((s) => s.trim());
        check('steps render as Cursor-style lines (verb + target)', labels.length > 0 && labels.every((s) => /^(Lendo|Leu|Explorando|Explorou|Editando|Editou|Criando|Criou|Executando|Executou|Pesquisando|Pesquisou|Processando|Processou|Falhou:)\s/.test(s)), labels.length + ' steps, e.g. ' + labels.slice(0, 3).join(' | '));
        const running = await page.locator('.maestro-step[data-state="running"]').count();
        const active = await page.locator('.maestro-activity').count();
        check('no step left "Running" in a finished session', active > 0 || running === 0, 'running=' + running);
        const ids = await page.locator('.maestro-step').evaluateAll((els) => els.map((el) => (el.closest('.maestro-feed')?.getAttribute('data-task-id') || '') + ':' + el.getAttribute('data-item-id')));
        check('each step appears once per task (start/finish paired by call id)', new Set(ids).size === ids.length, ids.length + ' lines');
        await checkCleanChat(page, 'steps session');
        const target = page.locator('details.maestro-step').first();
        await target.scrollIntoViewIfNeeded();
        await target.locator('> summary').click();
        const key = (await target.getAttribute('data-open-key')) || '';
        const sel = 'details[data-open-key="' + key + '"]';
        check('clicking a step expands its details', (await detailsOpen(page, sel)) === true && (await page.locator(sel + ' .maestro-step-body').isVisible()), key);
        await shot(page, 'steps-expanded');
        await page.waitForTimeout(3000);
        // Clicking the active tab refetches the history and rebuilds the whole log (same path as live updates).
        await page.locator('.maestro-tab[data-session-id="' + stepsSession + '"]').click();
        await page.waitForTimeout(2500);
        check('expanded step stays open after a full live re-render', (await detailsOpen(page, sel)) === true);
      });
    }


    // ---------------------------------------------------------------- flow: download (file link -> Hub Library -> real download)
    if (FLOWS.has('download')) {
      currentFlow = 'download';
      await step('download flow', async () => {
        const mainSession = sessionId;
        const tabs = await page.locator('.maestro-tab').count();
        await page.locator('.maestro-tab-add').click();
        await page.waitForFunction((n) => document.querySelectorAll('.maestro-tab').length > n, tabs, { timeout: 30_000 });
        await page.waitForFunction(() => document.querySelector('.maestro-tab')?.classList.contains('is-active'), null, { timeout: 30_000 });
        downloadSession = sessionId;
        sessionId = mainSession;
        check('download: fresh session tab created', !!downloadSession && downloadSession !== mainSession, downloadSession);

        // Downloads started by a target=_blank link surface on the popup page, so listen on the page and on every new page.
        const downloads = [];
        const watch = (p) => p.on('download', (d) => downloads.push(d));
        watch(page);
        context.on('page', watch);

        const abs = DL_FILE;
        const text = 'Crie o arquivo ' + DL_FILE_REL + ' com o conteúdo ' + DL_FILE_CONTENT + ' (apenas essa linha). Não altere mais nada. Na resposta final, dê o link de download em Markdown no formato [Baixar e2e-download-test.txt](' + abs + ') usando exatamente esse caminho absoluto.';
        const agentTurns = await page.locator('.maestro-turn--agent').count();
        await sendMessage(page, text);
        await waitIdle(page);
        await page.waitForFunction((n) => document.querySelectorAll('.maestro-turn--agent').length > n, agentTurns, { timeout: 180_000 });
        const deadline = Date.now() + 60_000;
        while (!existsSync(DL_FILE) && Date.now() < deadline) await page.waitForTimeout(1000);
        check('download: agent created the file on disk', existsSync(DL_FILE) && readFileSync(DL_FILE, 'utf8').trim() === DL_FILE_CONTENT);

        const chipSel = '.maestro-turn--agent a.maestro-file';
        const chip = page.locator(chipSel).first();
        const hasChip = await chip.waitFor({ state: 'visible', timeout: 90_000 }).then(() => true, () => false);
        check('download: the agent reply shows a file chip (not a dead link)', hasChip);
        if (!hasChip) {
          await shot(page, 'download-no-chip');
          return;
        }
        const href = (await chip.getAttribute('href')) || '';
        check('download: chip points at the Hub file route (never an absolute host path on the Habblaud origin)',
          /\/api\/maestro\/v1\/(agents\/[^/]+\/project-files\/content\?path=|work\/library\/files\/content\?path=blf_)/.test(href) && !href.includes('/mnt/storage/'), href);
        await shot(page, 'download-chip');

        // The file route publishes into the Hub Library and redirects to the library item.
        const abs401 = new URL(href, BASE_URL).toString();
        const hop = await page.request.get(abs401, { maxRedirects: 0 });
        let libUrl = abs401;
        if (hop.status() >= 300 && hop.status() < 400) {
          const loc = hop.headers()['location'] || '';
          libUrl = new URL(loc, abs401).toString();
          check('download: file link redirects to the Library item (same-origin proxy URL)', /\/api\/maestro\/v1\/work\/library\/files\/content\?path=blf_[A-Za-z0-9]+/.test(libUrl), libUrl);
        } else {
          check('download: file link redirects to the Library item (same-origin proxy URL)', /library\/files\/content\?path=blf_/.test(abs401), 'status ' + hop.status());
        }
        const libRes = await page.request.get(libUrl);
        check('download: Library URL serves the file as an attachment', libRes.status() === 200 && /^attachment/i.test(libRes.headers()['content-disposition'] || '') && (await libRes.text()).trim() === DL_FILE_CONTENT,
          'status ' + libRes.status() + ' ' + (libRes.headers()['content-disposition'] || ''));
        const libId = (libUrl.match(/path=(blf_[A-Za-z0-9]+)/) || [])[1];
        const lib = await hubJson('/api/v1/work/library/files?q=e2e-download-test&pageSize=50').catch(() => ({ items: [] }));
        check('download: the file is registered in the Hub Library', (lib.items || []).some((i) => i.path === libId && i.name === 'e2e-download-test.txt'), libId || 'no id');
        const libItem = (lib.items || []).find((i) => i.path === libId);
        check('download: the Library item is filed under the dev-maestro project', !!libItem && libItem.projectId === 'dev-maestro', libItem ? String(libItem.projectId) : 'item not found');

        // The click the user does: a real browser download with the right name and content.
        await chip.scrollIntoViewIfNeeded();
        await chip.click();
        const dlDeadline = Date.now() + 20_000;
        while (!downloads.length && Date.now() < dlDeadline) await page.waitForTimeout(250);
        check('download: clicking the chip triggers a browser download', downloads.length > 0);
        if (downloads.length) {
          const dl = downloads[0];
          const path = await dl.path();
          const got = path ? readFileSync(path, 'utf8').trim() : null;
          check('download: downloaded file name matches', dl.suggestedFilename() === 'e2e-download-test.txt', dl.suggestedFilename());
          check('download: downloaded content matches', got === DL_FILE_CONTENT, JSON.stringify(got));
        }
        context.off('page', watch);

        // Safety: traversal, absolute paths outside the project, secrets and unknown agents never download.
        const base = BASE_URL.replace(/\/+$/, '') + '/api/maestro/v1/agents/' + encodeURIComponent(AGENT) + '/project-files/content?path=';
        for (const bad of ['../../etc/passwd', '/etc/passwd', '..%2f..%2fetc%2fpasswd', '.env', '.git/config', MAESTRO_ROOT + '/../habblaud-test/package.json']) {
          const r = await page.request.get(base + (bad.includes('%') ? bad : encodeURIComponent(bad)), { maxRedirects: 0 });
          check('download: rejects ' + bad, r.status() >= 400 && r.status() < 500, 'status ' + r.status());
        }
        const unknown = await page.request.get(BASE_URL.replace(/\/+$/, '') + '/api/maestro/v1/agents/no-such-agent/project-files/content?path=' + encodeURIComponent(DL_FILE_REL), { maxRedirects: 0 });
        check('download: unknown agent is rejected', unknown.status() >= 400 && unknown.status() < 500, 'status ' + unknown.status());
        const blocked = await page.request.get(BASE_URL.replace(/\/+$/, '') + '/api/maestro/v1/vault/secrets');
        check('download: proxy allowlist still closed to other Hub routes', blocked.status() === 404, 'status ' + blocked.status());
        await shot(page, 'download-done');
      });
    }

    // ---------------------------------------------------------------- final layout re-check (titles grew)
    currentFlow = 'layout';
    const finalLayout = await tabLayout(page);
    const finalOverlap = finalLayout.tabs.filter((t) => rectsOverlap(t, finalLayout.add));
    check('"+" button still clear of tabs after titles changed', !!finalLayout.add && finalOverlap.length === 0);
  } catch (err) {
    check('unexpected error', false, String((err && err.message) || err).split('\n')[0]);
    await shot(page, 'failure');
  } finally {
    currentFlow = 'cleanup';
    const cancelled = await cancelOpenTasks(sessionId).catch((err) => {
      console.log(`cleanup: cancel failed: ${err.message}`);
      return [];
    });
    const removedPlans = removeNewPlanFiles(plansBefore);
    rmSync(TEST_FILE, { force: true });
    rmSync(DL_FILE, { force: true });
    if (downloadSession) cancelled.push(...(await cancelOpenTasks(downloadSession).catch(() => [])));
    console.log(`cleanup: session ${sessionId || '-'}; cancelled ${cancelled.length} open task(s) ${cancelled.join(' ')}; removed plan files: ${removedPlans.join(', ') || 'none'}; removed ${TEST_FILE_REL}`);
    await browser.close();
  }

  currentFlow = 'errors';
  check('zero console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
  check('zero page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
  check('zero HTTP >= 400 responses', httpErrors.length === 0, httpErrors.slice(0, 3).join(' | '));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed${SHOTS ? ' (screenshots: ' + SHOTS + ')' : ''}`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
