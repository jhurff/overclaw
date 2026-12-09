'use strict';
/**
 * Harbor Supply Co.: a fictional sample company for the public OverClaw demo.
 *
 * Everything here is invented. Names, addresses and numbers do not describe any
 * real business or person; email addresses use the reserved .example domain.
 * Used only by DEMO_MODE (see lib/demoMode.js). Never imports real Brain data.
 *
 *   seed(brainStore, nowMs)     build the whole sample brain
 *   refresh(brainStore, nowMs)  add fresh check-ins and activity so the swarm stays alive
 */

const HOUR = 3600000;
const DAY = 24 * HOUR;
const HB_ROOT = '08 - QA-and-Monitoring/Heartbeats/';

const AGENTS = [
  { key: 'marlin',  name: 'Marlin',  emoji: '🧭', role: 'Chief of Staff',           type: 'OpenClaw',      machine: 'Harbor-HQ',        min: 4,  job: 'inbox-triage',         cadence: 'hourly' },
  { key: 'skipper', name: 'Skipper', emoji: '⚓', role: 'Sales',                     type: 'Claude Cowork', machine: 'Harbor-Sales',     min: 12, job: 'pipeline-sweep',       cadence: 'hourly' },
  { key: 'beacon',  name: 'Beacon',  emoji: '🛟', role: 'Customer Support',          type: 'Cloud agent',   machine: 'Harbor-Cloud',     min: 21, job: 'support-queue-sweep',  cadence: 'hourly' },
  { key: 'ledger',  name: 'Ledger',  emoji: '📊', role: 'Reporting',                 type: 'Cursor',        machine: 'Harbor-Finance',   min: 33, job: 'kpi-snapshot',          cadence: 'hourly' },
  { key: 'anchor',  name: 'Anchor',  emoji: '📦', role: 'Purchasing and Inventory',  type: 'OpenClaw',      machine: 'Harbor-Warehouse', min: 46, job: 'inventory-level-check', cadence: 'hourly' },
];

// Small deterministic PRNG so every cold start looks the same shape.
function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, arr) => arr[Math.floor(r() * arr.length)];
const int = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
const pad = n => String(n).padStart(2, '0');
const iso = ms => new Date(ms).toISOString().slice(0, 10);
const ymd = ms => iso(ms).replace(/-/g, '');
function stamp(ms) {
  const d = new Date(ms);
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + '-' + pad(d.getUTCHours()) + '-' + pad(d.getUTCMinutes());
}
function isoWeek(ms) {
  const d = new Date(Date.UTC(new Date(ms).getUTCFullYear(), new Date(ms).getUTCMonth(), new Date(ms).getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return d.getUTCFullYear() + '-W' + pad(Math.ceil(((d - y0) / DAY + 1) / 7));
}

// ---------------------------------------------------------------------------
// Writers
// ---------------------------------------------------------------------------
function put(store, docPath, content, agent, tsMs, note) {
  store.putDoc(docPath, content, { updatedBy: agent, changeNote: note || 'Demo seed' });
  store.db.prepare('UPDATE documents SET created_at = ?, updated_at = ? WHERE path = ?').run(tsMs, tsMs, docPath);
  store.db.prepare('UPDATE document_versions SET saved_at = ? WHERE path = ?').run(tsMs, docPath);
}
function activity(store, agent, op, docPath, tsMs, ok) {
  store.db.prepare('INSERT INTO brain_activity(agent, op, path, ok, ts, agent_raw) VALUES (?, ?, ?, ?, ?, ?)')
    .run(agent, op, docPath || null, ok === false ? 0 : 1, tsMs, agent);
}

// ---------------------------------------------------------------------------
// Heartbeats
// ---------------------------------------------------------------------------
const HB_FACTS = {
  marlin: [
    r => 'Inbox triage: ' + int(r, 9, 24) + ' new, ' + int(r, 1, 4) + ' routed to Skipper, ' + int(r, 1, 3) + ' to Beacon',
    r => 'Calendar: ' + int(r, 2, 6) + ' meetings today, briefing sent to the owner',
    r => 'Task board: ' + int(r, 2, 5) + ' inbox, ' + int(r, 3, 5) + ' in progress, 1 blocked',
    r => 'Approvals waiting on a human: ' + int(r, 0, 2),
  ],
  skipper: [
    r => 'Pipeline: ' + int(r, 11, 19) + ' open quotes worth $' + int(r, 62, 118) + 'k, ' + int(r, 1, 3) + ' going stale',
    r => 'Follow-ups sent: ' + int(r, 2, 8) + ' dealer check-ins',
    r => 'New RFQs received: ' + int(r, 0, 3),
    r => 'Quote turnaround today: ' + int(r, 2, 6) + 'h median (goal: under 4h)',
  ],
  beacon: [
    r => 'Support queue: ' + int(r, 3, 14) + ' open, ' + int(r, 0, 2) + ' waiting on customer',
    r => 'Tickets resolved since last check: ' + int(r, 2, 9),
    r => 'First response time: ' + int(r, 6, 28) + ' min',
    r => 'Escalated to a human: ' + int(r, 0, 2),
  ],
  ledger: [
    r => 'KPI snapshot written: revenue, margin, DSO, fill rate',
    r => 'Fill rate yesterday: ' + (94 + Math.floor(r() * 50) / 10).toFixed(1) + '%',
    r => 'Invoices over 30 days: ' + int(r, 6, 15) + ' ($' + int(r, 21, 58) + 'k)',
    r => 'Reconciliation: ' + int(r, 0, 3) + ' mismatches flagged for review',
  ],
  anchor: [
    r => 'Stock check: ' + int(r, 1, 6) + ' SKUs below reorder point',
    r => 'Purchase orders drafted: ' + int(r, 0, 3) + ' (waiting on approval)',
    r => 'Inbound shipments today: ' + int(r, 1, 4),
    r => 'Supplier lead-time watch: ' + int(r, 0, 2) + ' delays reported',
  ],
};

function heartbeatDoc(agent, slotMs, r) {
  const lines = HB_FACTS[agent.key].map(f => '- ' + f(r));
  return '---\n'
    + 'agent: ' + agent.key + '\n'
    + 'job: ' + agent.job + '\n'
    + 'status: ok\n'
    + 'timestamp: ' + new Date(slotMs).toISOString() + '\n'
    + '---\n'
    + '## Heartbeat: ' + agent.name + ' (' + agent.role + ')\n\n'
    + '- Status: OK\n'
    + '- Machine: ' + agent.machine + '\n'
    + lines.join('\n') + '\n';
}

function hbPath(agent, slotMs, suffix) {
  return HB_ROOT + agent.machine + '/' + agent.name + '/' + stamp(slotMs) + '-' + (suffix || agent.job) + '.md';
}

/** The hourly slot (this agent's minute offset) at or before nowMs. */
function lastSlot(agent, nowMs) {
  const d = new Date(nowMs);
  let slot = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), agent.min, 0);
  if (slot > nowMs) slot -= HOUR;
  return slot;
}

function writeHeartbeats(store, nowMs, hoursBack, stepFn) {
  for (const agent of AGENTS) {
    const newest = lastSlot(agent, nowMs);
    for (let h = 0; h <= hoursBack; h++) {
      if (!stepFn(h)) continue;
      const slot = newest - h * HOUR;
      const p = hbPath(agent, slot);
      if (store.getDoc(p)) continue;
      const r = rng(slot / 60000 + agent.min);
      put(store, p, heartbeatDoc(agent, slot, r), agent.key, slot + 20000, 'Heartbeat');
      activity(store, agent.key, 'write', p, slot + 20000);
    }
  }
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------
function buildDocs(now) {
  const day = n => iso(now - n * DAY);
  const tid = (n, seq) => 'TASK-' + ymd(now - n * DAY) + '-' + String(seq).padStart(3, '0');
  const T = {
    price: tid(0, 1), clearance: tid(1, 2), rfq: tid(0, 3),
    campaign: tid(3, 1), macros: tid(4, 2), reorder: tid(5, 1),
    freight: tid(9, 1),
    wk: tid(2, 1), tide: tid(3, 2), paint: tid(3, 3), returns: tid(7, 1),
    sTriage: tid(40, 1), sPipe: tid(40, 2), sQueue: tid(40, 3), sKpi: tid(40, 4), sStock: tid(40, 5),
  };
  const week = isoWeek(now);
  const docs = [];
  const add = (p, content, agent, hoursAgo) => docs.push({ p, content, agent, ts: now - hoursAgo * HOUR });

  add('README.md', [
    '# Harbor Supply Co. company brain (demo)',
    '',
    '> **Demo data.** Harbor Supply Co. is a fictional company created for this public OverClaw demo.',
    '> Every person, account, number and agent below is invented. The demo is read-only.',
    '',
    'This is a sample company brain: the shared memory a small team and its AI agents work from.',
    'It holds the playbooks (SOPs), goals, decisions, projects and a task board, and each agent logs',
    'its check-ins here so a human can see what the swarm is doing.',
    '',
    '- Start with [[00 - Home/Company Profile]] and [[00 - Home/Goals 2027]].',
    '- Browse the playbooks in 01 - SOPs, and the decisions in 00 - Home/Decisions.',
    '- Open the Task Board and Agents views to see the swarm at work.',
    '',
    'OverClaw is open source: https://github.com/jhurff/overclaw',
    '',
  ].join('\n'), 'marlin', 70);

  add('00 - Home/README.md', [
    '# Home',
    '',
    'Demo data: Harbor Supply Co. (fictional).',
    '',
    '| Page | What it is |',
    '|---|---|',
    '| [[00 - Home/Company Profile]] | Who we are, what we sell, who we serve |',
    '| [[00 - Home/Goals 2027]] | Company goals and the numbers we track |',
    '| [[00 - Home/Decisions Log]] | Decisions we made and why |',
    '| [[00 - Home/VAULT-INDEX]] | Map of the brain |',
    '',
  ].join('\n'), 'marlin', 70);

  add('00 - Home/VAULT-INDEX.md', [
    '# Brain index',
    '',
    '- 00 - Home: profile, goals, decisions',
    '- 01 - SOPs: how we do recurring work',
    '- 02 - Projects: one folder per active project',
    '- 03 - Agents: registry, identity, task board, notifications',
    '- 04 - Accounts: notes on key dealer accounts (fictional)',
    '- 05 - Research: market and competitor notes',
    '- 06 - Loops: recurring agent routines',
    '- 07 - Weekly-Reviews: one note per week',
    '- 08 - QA-and-Monitoring: heartbeats and session logs',
    '',
  ].join('\n'), 'marlin', 69);

  add('00 - Home/Company Profile.md', [
    '---',
    'title: Company Profile',
    'tags: [company, profile, demo]',
    '---',
    '# Harbor Supply Co.',
    '',
    '**Demo data: a fictional company.**',
    '',
    'Harbor Supply Co. is a family-owned wholesale distributor of marine and outdoor hardware.',
    '',
    '- **Founded:** 1994, regional distributor on the Gulf coast',
    '- **People:** 38 employees, 2 warehouses, 5 AI agents',
    '- **Catalog:** about 1,900 active SKUs: marine paint, fasteners, rope and rigging, bilge pumps, trailer parts',
    '- **Customers:** 410 active dealer and boatyard accounts, mostly independent shops',
    '- **Average order:** $1,850. Top 40 accounts make up 52% of revenue',
    '- **Ordering:** phone, email and a dealer portal. Quotes go out within 4 business hours',
    '',
    '## How the agents help',
    '',
    '| Agent | Job |',
    '|---|---|',
    '| Marlin | Chief of staff: inbox triage, briefings, keeps the task board honest |',
    '| Skipper | Sales: quotes, follow-ups, pipeline hygiene |',
    '| Beacon | Support: shared queue, returns, backorder updates |',
    '| Ledger | Reporting: daily KPIs and the weekly sales report |',
    '| Anchor | Purchasing: reorder points, supplier POs, inbound shipments |',
    '',
    'Agents draft and prepare. People approve anything that spends money, changes a price or goes to a customer for the first time.',
    '',
  ].join('\n'), 'marlin', 68);

  add('00 - Home/Goals 2027.md', [
    '---',
    'title: Goals 2027',
    'tags: [goals, okr, demo]',
    '---',
    '# Goals 2027',
    '',
    '**Demo data: fictional numbers.**',
    '',
    '## 1. Grow dealer revenue 12%',
    '- Win 45 new dealer accounts (today: 410 active)',
    '- Keep the top 40 accounts above 95% retention',
    '- Launch the spring boating season campaign by March 1',
    '',
    '## 2. Make every customer wait less',
    '- Quote turnaround under 4 business hours, 95% of the time',
    '- First support response under 30 minutes',
    '- Order fill rate at 97% or better',
    '',
    '## 3. Stop running out of the things that sell',
    '- Reorder points set for the top 200 SKUs',
    '- Stockouts on top-200 SKUs under 1% of days',
    '- Cut slow-moving inventory by $120k',
    '',
    '## 4. Keep the books clean and cash moving',
    '- Days sales outstanding under 38',
    '- Weekly sales report out every Monday by 9:00',
    '',
    '## Scoreboard (latest check by Ledger)',
    '',
    '| Measure | Goal | Now |',
    '|---|---|---|',
    '| Quote turnaround (median) | under 4h | 3.6h |',
    '| First response time | under 30 min | 17 min |',
    '| Fill rate | 97% | 96.2% |',
    '| DSO | under 38 days | 41 days |',
    '| New accounts this year | 45 | 31 |',
    '',
  ].join('\n'), 'ledger', 30);

  add('00 - Home/Decisions Log.md', [
    '# Decisions Log',
    '',
    '**Demo data (fictional).** One line per decision. Each links to the full note.',
    '',
    '| ID | Date | Decision |',
    '|---|---|---|',
    '| D-001 | ' + day(80) + ' | [[00 - Home/Decisions/D-001 Agents draft, people approve]] |',
    '| D-002 | ' + day(61) + ' | [[00 - Home/Decisions/D-002 Quote turnaround target of 4 hours]] |',
    '| D-003 | ' + day(44) + ' | [[00 - Home/Decisions/D-003 One shared support queue]] |',
    '| D-004 | ' + day(27) + ' | [[00 - Home/Decisions/D-004 Reorder points before new suppliers]] |',
    '| D-005 | ' + day(9) + ' | [[00 - Home/Decisions/D-005 Price changes need two approvals]] |',
    '',
  ].join('\n'), 'marlin', 24 * 9);

  const decision = (id, title, d, ctx, dec, why, ago, who) => add('00 - Home/Decisions/' + id + ' ' + title + '.md', [
    '---',
    'id: ' + id,
    'title: ' + title,
    'date: ' + d,
    'status: accepted',
    '---',
    '# ' + id + ': ' + title,
    '',
    '**Demo data (fictional).**',
    '',
    '## Context',
    ctx,
    '',
    '## Decision',
    dec,
    '',
    '## Why',
    why,
    '',
  ].join('\n'), who, ago);

  decision('D-001', 'Agents draft, people approve', day(80),
    'We started using AI agents for quotes, support replies and purchasing and needed a clear line.',
    'Agents may read, summarize, draft and file. A person approves anything that spends money, changes a price, or is the first message to a new customer.',
    'It keeps the speed of the agents without handing them the checkbook. We can loosen it per task once it has a clean record.',
    24 * 80, 'marlin');
  decision('D-002', 'Quote turnaround target of 4 hours', day(61),
    'Dealers told us the first supplier to quote usually wins the order.',
    'Every quote request gets a draft within 4 business hours. Skipper drafts, a salesperson sends.',
    'Median turnaround was 11 hours. Faster quotes are the cheapest growth we have.',
    24 * 61, 'skipper');
  decision('D-003', 'One shared support queue', day(44),
    'Support requests came in through email, phone notes and the dealer portal and some were dropped.',
    'All channels feed one queue that Beacon works first. Anything about money or safety goes to a person.',
    'One queue means one place to measure response time and nothing falls between inboxes.',
    24 * 44, 'beacon');
  decision('D-004', 'Reorder points before new suppliers', day(27),
    'Stockouts on fast movers were costing us more than any price gap with competitors.',
    'Anchor sets and tunes reorder points for the top 200 SKUs before we onboard additional suppliers.',
    'Fixing replenishment is cheaper and faster than changing who we buy from.',
    24 * 27, 'anchor');
  decision('D-005', 'Price changes need two approvals', day(9),
    'A draft price list went out with a margin error during a pilot.',
    'Any price change needs the sales lead and the controller to approve. Agents can prepare the change and show the margin impact only.',
    'A bad price is expensive and public. Two sets of eyes is a small cost.',
    24 * 9, 'ledger');

  const sop = (n, title, owner, steps, ago) => add('01 - SOPs/SOP-00' + n + ' ' + title + '.md', [
    '---',
    'id: SOP-00' + n,
    'title: ' + title,
    'owner: ' + owner,
    'status: active',
    '---',
    '# SOP-00' + n + ': ' + title,
    '',
    '**Demo data (fictional).**',
    '',
    '**Owner:** ' + owner,
    '',
    '## Steps',
    ...steps.map((s, i) => (i + 1) + '. ' + s),
    '',
  ].join('\n'), owner.toLowerCase(), ago);

  sop(1, 'Customer Quote Turnaround', 'Skipper', [
    'A quote request arrives by email, phone note or the dealer portal. Marlin routes it to Skipper.',
    'Skipper checks stock with Anchor and pulls the dealer price tier.',
    'Skipper drafts the quote and calculates margin. Anything under 18% margin is flagged.',
    'A salesperson reviews and sends the quote. Target: within 4 business hours.',
    'Skipper logs the quote in the pipeline and sets a follow-up for 3 business days later.',
  ], 24 * 20);
  sop(2, 'Returns and RMA', 'Beacon', [
    'Customer reports a problem. Beacon opens a ticket and asks for the invoice number and a photo.',
    'Within warranty and under $250: Beacon issues an RMA number and a prepaid label.',
    'Over $250, or out of warranty: send to the support lead for approval.',
    'When the item is received, the warehouse confirms and Beacon triggers a credit or replacement.',
    'Beacon tags the ticket with a cause code so Ledger can report on returns monthly.',
  ], 24 * 7);
  sop(3, 'Backorder Communication', 'Beacon', [
    'Anchor flags an SKU that will ship late and gives the new expected date.',
    'Beacon lists every open order that includes the SKU.',
    'Beacon drafts one short update per dealer: what is late, the new date, and the options.',
    'A person approves the batch. Beacon sends and updates the tickets.',
    'Anchor re-checks the date weekly until it ships.',
  ], 24 * 15);
  sop(4, 'Weekly Sales Report', 'Ledger', [
    'Every Monday at 7:00 Ledger pulls last week\'s orders from the order system.',
    'Ledger writes the report: revenue, margin, fill rate, top 10 accounts, accounts that went quiet.',
    'Ledger saves it in 07 - Weekly-Reviews and links it on the task board.',
    'Marlin adds a three-line summary to the owner\'s Monday briefing.',
  ], 24 * 2);
  sop(5, 'New Account Onboarding', 'Skipper', [
    'Collect the credit application, resale certificate and delivery addresses.',
    'Ledger runs the credit check and proposes terms. The controller approves.',
    'Skipper sets the price tier and creates the account note in 04 - Accounts.',
    'Beacon sends the welcome pack and the dealer portal invite.',
    'Skipper schedules a 30-day check-in call.',
  ], 24 * 30);
  sop(6, 'Supplier Purchase Order Approval', 'Anchor', [
    'Anchor drafts a PO when stock drops below the reorder point.',
    'Under $5,000: the warehouse manager approves. Over $5,000: the owner approves too.',
    'Anchor sends the approved PO and records the expected delivery date.',
    'On receipt the warehouse checks the quantities and Anchor closes the PO.',
  ], 24 * 12);

  add('02 - Projects/README.md', '# Projects\n\nDemo data (fictional). One folder per project: README, BRIEF and LOG.\n\n- [[02 - Projects/Spring Boating Season Campaign/README]]\n- [[02 - Projects/Support Macro Library Refresh/README]]\n- [[02 - Projects/Automated Reorder Points/README]]\n', 'marlin', 24 * 10);

  const project = (name, brief, log, owner, agoReadme) => {
    add('02 - Projects/' + name + '/README.md', '# ' + name + '\n\n**Demo data (fictional).**\n\n**Owner:** ' + owner + '\n\n' + brief.summary + '\n\n- [[02 - Projects/' + name + '/BRIEF]]\n- [[02 - Projects/' + name + '/LOG]]\n', owner.toLowerCase(), agoReadme);
    add('02 - Projects/' + name + '/BRIEF.md', '# Brief: ' + name + '\n\n## Goal\n' + brief.goal + '\n\n## Scope\n' + brief.scope.map(s => '- ' + s).join('\n') + '\n\n## Done when\n' + brief.done.map(s => '- ' + s).join('\n') + '\n', owner.toLowerCase(), agoReadme + 5);
    add('02 - Projects/' + name + '/LOG.md', '# Log: ' + name + '\n\n' + log.map(l => '- **' + l[0] + '** (' + l[1] + '): ' + l[2]).join('\n') + '\n', owner.toLowerCase(), 6);
  };
  project('Spring Boating Season Campaign', {
    summary: 'Email and phone campaign to dealers ahead of the March boating season.',
    goal: 'Lift spring pre-season orders 15% over last year.',
    scope: ['Segment dealers by what they bought last spring', 'Draft three emails and a call script', 'Offer an early-order freight discount'],
    done: ['Segments approved by the sales lead', 'Emails scheduled', 'Pre-season orders tracked weekly by Ledger'],
  }, [
    [day(3), 'Skipper', 'Pulled last spring orders and built four dealer segments.'],
    [day(2), 'Marlin', 'Sales lead approved the segments. Freight discount waits on D-005 sign-off.'],
    [day(1), 'Skipper', 'Drafted email 1 of 3 and the call script.'],
  ], 'Skipper', 24 * 6);
  project('Support Macro Library Refresh', {
    summary: 'Rewrite the canned replies Beacon uses so they are shorter and answer the actual question.',
    goal: 'Cut average replies per ticket from 2.4 to 1.8.',
    scope: ['Review the 30 most used macros', 'Merge duplicates', 'Add the returns and backorder wording from SOP-002 and SOP-003'],
    done: ['Macro list signed off by the support lead', 'Two weeks of tickets show fewer follow-ups'],
  }, [
    [day(4), 'Beacon', 'Ranked macros by use. 11 cover 80% of tickets.'],
    [day(2), 'Beacon', 'Rewrote the top 6. Waiting on review.'],
  ], 'Beacon', 24 * 4);
  project('Automated Reorder Points', {
    summary: 'Set and keep tuned a reorder point for each of the top 200 SKUs.',
    goal: 'Stockouts on top-200 SKUs under 1% of days.',
    scope: ['Use 12 months of sales and supplier lead times', 'Flag SKUs where lead time is unreliable', 'Draft POs for approval, never send'],
    done: ['Top 50 calibrated and reviewed', 'Top 200 calibrated', 'Monthly retune is a standing task'],
  }, [
    [day(5), 'Anchor', 'Calculated first-pass reorder points for the top 50 SKUs.'],
    [day(3), 'Anchor', 'Marine paint lead times swing a lot. Added a safety stock rule.'],
    [day(1), 'Ledger', 'Checked the first 20 against actual stockouts. Two need a higher buffer.'],
  ], 'Anchor', 24 * 5);

  add('03 - Agents/AGENT-IDENTITY.md', [
    '# Agent identity',
    '',
    'Demo data (fictional). Rules every Harbor Supply agent follows.',
    '',
    '- Sign every note with your agent name.',
    '- Write what you did to the brain when you finish, not later.',
    '- Draft, never send, anything that goes to a customer for the first time.',
    '- Never spend money or change a price. Prepare it and ask.',
    '- When blocked, say what you need and from whom.',
    '',
  ].join('\n'), 'marlin', 24 * 40);

  const regRows = AGENTS.map(a => '| **' + a.name + '** | ' + a.name + ' (' + a.type + ') | ' + a.type + ' | ' + a.machine + ' | ' + a.key + '@harborsupply.example | ' + a.role + ' | 🟢 Active | ' + day(40 + AGENTS.indexOf(a) * 3) + ' | Heartbeats/' + a.machine + '/' + a.name + '/ |');
  add('03 - Agents/Agent Registry.md', [
    '# Agent Registry',
    '',
    'Demo data (fictional). OverClaw reads this table to build the roster.',
    '',
    '| Nickname | Agent | Type | Machine | Account | Primary Role | Status | Registered | Heartbeats |',
    '|---|---|---|---|---|---|---|---|---|',
    ...regRows,
    '',
    '## Routines',
    '',
    AGENTS.map(a => '- **' + a.name + '**: ' + a.job + ' (' + a.cadence + ')').join('\n'),
    '',
  ].join('\n'), 'marlin', 24 * 3);

  add('03 - Agents/Coordination/README.md', [
    '# Coordination',
    '',
    'Demo data (fictional). How work moves between people and agents.',
    '',
    '1. Anyone drafts a task. It lands in Inbox on the Task Board.',
    '2. The owner agent claims it and moves it to In Progress.',
    '3. If it needs something it cannot get, it moves to Blocked and says what is needed.',
    '4. When finished, the agent writes the result in the task note and moves it to Done.',
    '',
    'Standing tasks (daily and weekly routines) live on their own tab and never sit in In Progress.',
    '',
  ].join('\n'), 'marlin', 24 * 30);

  const taskRow = (id, title) => '[' + id + '](Tasks/' + id + '.md) | ' + title;
  add('03 - Agents/Coordination/Task Board.md', [
    '# Task Board',
    '',
    '**Demo data (fictional).** OverClaw reads this file to draw the board.',
    '',
    '## 📥 Inbox',
    '',
    '| Task ID | Title | Assigned To | Priority | Deadline | Created |',
    '|---|---|---|---|---|---|',
    '| ' + taskRow(T.price, 'Draft the Q1 price update letter for wholesale accounts') + ' | Marlin | High | ' + day(-6) + ' | ' + day(0) + ' |',
    '| ' + taskRow(T.clearance, 'List the 20 slowest-moving SKUs for a clearance offer') + ' | Ledger | Medium | ' + day(-10) + ' | ' + day(1) + ' |',
    '| ' + taskRow(T.rfq, 'Answer the RFQ from Gull Island Resort (dock hardware)') + ' | Skipper | High | ' + day(-2) + ' | ' + day(0) + ' |',
    '',
    '## 🔄 In Progress',
    '',
    '| Task ID | Title | Agent | Started | Deadline |',
    '|---|---|---|---|---|',
    '| ' + taskRow(T.campaign, 'Spring boating season campaign: segment dealers and draft emails') + ' | Skipper | ' + day(3) + ' | ' + day(-14) + ' |',
    '| ' + taskRow(T.macros, 'Refresh support macros for returns and backorders') + ' | Beacon | ' + day(4) + ' | ' + day(-5) + ' |',
    '| ' + taskRow(T.reorder, 'Calibrate reorder points for the top 50 SKUs') + ' | Anchor | ' + day(5) + ' | ' + day(-7) + ' |',
    '| ' + taskRow(T.sTriage, 'Hourly inbox triage') + ' | Marlin | ' + day(40) + ' | |',
    '| ' + taskRow(T.sPipe, 'Hourly pipeline sweep') + ' | Skipper | ' + day(40) + ' | |',
    '| ' + taskRow(T.sQueue, 'Hourly support queue sweep') + ' | Beacon | ' + day(40) + ' | |',
    '| ' + taskRow(T.sKpi, 'Hourly KPI snapshot') + ' | Ledger | ' + day(40) + ' | |',
    '| ' + taskRow(T.sStock, 'Hourly inventory level check') + ' | Anchor | ' + day(40) + ' | |',
    '',
    '## 🚫 Blocked',
    '',
    '| Task ID | Title | Agent | Blocked Since | Reason |',
    '|---|---|---|---|---|',
    '| ' + taskRow(T.freight, 'Update the freight rate table') + ' | Anchor | ' + day(3) + ' | Waiting on the carrier to send the new rate sheet. Needs a person to chase. |',
    '',
    '## ✅ Done (Recent)',
    '',
    '| Task ID | Title | Agent | Completed | Output |',
    '|---|---|---|---|---|',
    '| ' + taskRow(T.wk, 'Weekly sales report') + ' | Ledger | ' + day(2) + ' | [[07 - Weekly-Reviews/' + week + ']] |',
    '| ' + taskRow(T.tide, 'Onboard Tidewater Hardware as a wholesale account') + ' | Skipper | ' + day(3) + ' | [[04 - Accounts/Tidewater Hardware]] |',
    '| ' + taskRow(T.paint, 'Clear the marine paint backorder complaints') + ' | Beacon | ' + day(3) + ' | 9 dealers updated, 2 credits issued |',
    '| ' + taskRow(T.returns, 'Publish the returns SOP v2') + ' | Marlin | ' + day(7) + ' | [[01 - SOPs/SOP-002 Returns and RMA]] |',
    '',
    '*Last reviewed: ' + day(0) + ' by Marlin*',
    '',
  ].join('\n'), 'marlin', 1);

  const task = (id, title, status, agent, priority, deadline, desc, body, ago, extra) => add('03 - Agents/Coordination/Tasks/' + id + '.md', [
    '---',
    'task_id: ' + id,
    'title: "' + title + '"',
    'status: ' + status,
    'assigned_to: ' + agent,
    'priority: ' + priority,
    'deadline: ' + (deadline || '"—"'),
    'description: "' + desc + '"',
    ...(extra || []),
    '---',
    '# ' + id + ': ' + title,
    '',
    '**Demo data (fictional).**',
    '',
    body,
    '',
  ].join('\n'), agent.toLowerCase(), ago);

  task(T.price, 'Draft the Q1 price update letter for wholesale accounts', 'inbox', 'Marlin', 'High', day(-6), 'Letter and margin table for the Q1 price change.',
    '## Objective\nDraft the letter and a one-page margin table. Per D-005 the sales lead and the controller both approve before anything goes out.\n\n## Acceptance criteria\n- [ ] Letter under 250 words\n- [ ] Margin impact by category\n- [ ] Both approvals recorded', 6);
  task(T.clearance, 'List the 20 slowest-moving SKUs for a clearance offer', 'inbox', 'Ledger', 'Medium', day(-10), 'Slow movers and the cash tied up in them.',
    '## Objective\nRank SKUs by months of stock on hand. Show cost, quantity and last sale date.', 20);
  task(T.rfq, 'Answer the RFQ from Gull Island Resort (dock hardware)', 'inbox', 'Skipper', 'High', day(-2), 'Quote for stainless dock cleats, bumpers and rope.',
    '## Objective\nDraft a quote within 4 business hours (SOP-001). Check stock with Anchor first.\n\n## Notes\nNew account, so a person sends the first quote.', 3);
  task(T.campaign, 'Spring boating season campaign: segment dealers and draft emails', 'inProgress', 'Skipper', 'High', day(-14), 'Dealer segments, three emails, one call script.',
    '## Progress\n- ' + day(3) + ': Segments built from last spring orders.\n- ' + day(2) + ': Sales lead approved segments.\n- ' + day(1) + ': Email 1 drafted.\n\n## Next\nEmails 2 and 3, then the call script.', 20);
  task(T.macros, 'Refresh support macros for returns and backorders', 'inProgress', 'Beacon', 'Medium', day(-5), 'Shorter canned replies that answer the question.',
    '## Progress\n- ' + day(4) + ': Ranked macros by use.\n- ' + day(2) + ': Rewrote the top 6.\n\n## Next\nSupport lead review.', 30);
  task(T.reorder, 'Calibrate reorder points for the top 50 SKUs', 'inProgress', 'Anchor', 'High', day(-7), 'Reorder point per SKU from sales and lead times.',
    '## Progress\n- ' + day(5) + ': First pass done.\n- ' + day(3) + ': Added a safety stock rule for paint.\n- ' + day(1) + ': Ledger checked 20 against stockouts, 2 need a bigger buffer.', 12);
  task(T.freight, 'Update the freight rate table', 'blocked', 'Anchor', 'Medium', day(-3), 'New carrier rates for Q1.',
    '## Blocked\nThe carrier has not sent the new rate sheet. A person needs to chase the account rep.', 24 * 3);
  task(T.wk, 'Weekly sales report', 'done', 'Ledger', 'Medium', day(2), 'Weekly revenue, margin and fill rate.',
    '## Result\nPublished [[07 - Weekly-Reviews/' + week + ']]. Revenue up 4% on the prior week, fill rate 96.2%.', 24 * 2);
  task(T.tide, 'Onboard Tidewater Hardware as a wholesale account', 'done', 'Skipper', 'Medium', day(3), 'New dealer account from credit check to welcome pack.',
    '## Result\nCredit approved at net 30. Account note written. Welcome pack and portal invite sent by Beacon.', 24 * 3);
  task(T.paint, 'Clear the marine paint backorder complaints', 'done', 'Beacon', 'High', day(3), 'Update every dealer with an open paint order.',
    '## Result\n9 dealers updated with the new date, 2 credits issued with approval.', 24 * 3);
  task(T.returns, 'Publish the returns SOP v2', 'done', 'Marlin', 'Low', day(7), 'Clearer RMA steps and the $250 approval line.',
    '## Result\nPublished as [[01 - SOPs/SOP-002 Returns and RMA]].', 24 * 7);

  const cron = key => AGENTS.find(a => a.key === key).min + ' * * * *';
  const standing = (id, title, agent, cadence, job, desc) => task(id, title, 'inProgress', agent, 'Medium', null, desc,
    '## What this does\n' + desc + '\n\nRuns on a schedule. Each run leaves a heartbeat in 08 - QA-and-Monitoring/Heartbeats.', 2,
    ['type: standing', 'standing_status: active', 'cadence: ' + cadence, 'heartbeat_job: ' + job]);
  standing(T.sTriage, 'Hourly inbox triage', 'Marlin', cron('marlin'), 'inbox-triage', 'Sort the shared inbox, route requests to the right agent, flag anything urgent.');
  standing(T.sPipe, 'Hourly pipeline sweep', 'Skipper', cron('skipper'), 'pipeline-sweep', 'Review open quotes, flag stale ones, draft follow-ups.');
  standing(T.sQueue, 'Hourly support queue sweep', 'Beacon', cron('beacon'), 'support-queue-sweep', 'Work the support queue, resolve what is routine, escalate the rest.');
  standing(T.sKpi, 'Hourly KPI snapshot', 'Ledger', cron('ledger'), 'kpi-snapshot', 'Refresh the KPI snapshot: revenue, margin, fill rate, DSO.');
  standing(T.sStock, 'Hourly inventory level check', 'Anchor', cron('anchor'), 'inventory-level-check', 'Compare stock to reorder points and draft POs for approval.');

  for (const a of AGENTS) {
    add('03 - Agents/Profiles/' + a.name + '.md', '# ' + a.name + '\n\n**Demo data (fictional).**\n\n- **Role:** ' + a.role + '\n- **Runs on:** ' + a.machine + ' (' + a.type + ')\n- **Routine:** ' + a.job + ' (' + a.cadence + ')\n- **Rule:** drafts and prepares, a person approves anything that spends money or goes to a new customer.\n', a.key, 24 * 25);
  }

  add('03 - Agents/Notifications/README.md', '# Notifications\n\nDemo data (fictional). One folder per agent. A file here is a message waiting for that agent. Handled messages are renamed with a HANDLED- prefix.\n', 'marlin', 24 * 30);
  add('03 - Agents/Notifications/skipper/' + stamp(now - 5 * HOUR) + '-task-assigned.md', '# Task assigned: ' + T.rfq + '\n\n- **Assigned by:** Marlin\n- **Title:** Answer the RFQ from Gull Island Resort (dock hardware)\n- **Due:** ' + day(0) + '\n', 'marlin', 5);
  add('03 - Agents/Notifications/anchor/HANDLED-' + stamp(now - 30 * HOUR) + '-task-assigned.md', '# Task assigned: ' + T.reorder + '\n\n- **Assigned by:** Marlin\n- **Status:** handled, work started\n', 'marlin', 30);

  const acct = (name, kind, tier, notes, ago) => add('04 - Accounts/' + name + '.md', [
    '# ' + name,
    '',
    '**Demo data: a fictional account.**',
    '',
    '- **Type:** ' + kind,
    '- **Price tier:** ' + tier,
    '- **Contact:** purchasing@' + name.toLowerCase().replace(/[^a-z]/g, '') + '.example',
    '',
    '## Notes',
    ...notes.map(n => '- ' + n),
    '',
  ].join('\n'), 'skipper', ago);
  acct('Pelican Bay Marine', 'Marina and boatyard', 'Tier A', ['Top-10 account. Buys paint and fasteners every month.', 'Pays in 28 days on average.', 'Likes a call before price changes.'], 24 * 12);
  acct('Northgate Boatworks', 'Boat builder', 'Tier A', ['Large seasonal orders each February.', 'Asked about volume pricing on rigging.'], 24 * 18);
  acct('Tidewater Hardware', 'Independent hardware store', 'Tier C', ['New account. Net 30 approved.', '30-day check-in call scheduled.'], 24 * 3);
  acct('Gull Island Resort', 'Resort and marina (prospect)', 'Tier B (proposed)', ['RFQ open for dock hardware.', 'First quote must be sent by a person.'], 24 * 1);
  acct('Sandpiper Outfitters', 'Fishing and outdoor retailer', 'Tier B', ['Orders trailer parts and bilge pumps.', 'Went quiet for 6 weeks. Skipper has a reactivation note drafted.'], 24 * 8);

  add('05 - Research/README.md', '# Research\n\nDemo data (fictional). Market notes and competitor checks.\n', 'marlin', 24 * 30);
  add('05 - Research/Competitor pricing check.md', [
    '# Competitor pricing check',
    '',
    '**Demo data (fictional).**',
    '',
    'Skipper compared our dealer prices to two regional distributors for 25 fast-moving SKUs.',
    '',
    '| Category | Us vs. median competitor |',
    '|---|---|',
    '| Marine paint | +2% |',
    '| Fasteners | -1% |',
    '| Rope and rigging | +4% |',
    '| Bilge pumps | -3% |',
    '',
    'Takeaway: we are close on price. Rope and rigging is the one to look at, but any change follows D-005.',
    '',
  ].join('\n'), 'skipper', 24 * 14);

  add('06 - Loops/README.md', '# Loops\n\nDemo data (fictional). Recurring routines the agents run.\n\n- [[06 - Loops/loop-heartbeat]]\n', 'marlin', 24 * 30);
  add('06 - Loops/loop-heartbeat.md', [
    '# Loop: heartbeat',
    '',
    '**Demo data (fictional).**',
    '',
    'Every agent checks in on a schedule and writes a short note to its heartbeat folder.',
    '',
    '1. Read the task board for anything assigned to you.',
    '2. Do the routine (inbox triage, queue sweep, stock check).',
    '3. Write a heartbeat: status, what you checked, what you did.',
    '4. If something needs a person, write a NEEDS-ATTENTION heartbeat that says exactly what.',
    '',
    'OverClaw turns these notes into the swarm view, the feed and the silence alerts.',
    '',
  ].join('\n'), 'marlin', 24 * 30);

  add('07 - Weekly-Reviews/' + week + '.md', [
    '---',
    'title: Weekly review ' + week,
    '---',
    '# Weekly review ' + week,
    '',
    '**Demo data (fictional).** Written by Ledger.',
    '',
    '| Measure | This week | Last week |',
    '|---|---|---|',
    '| Revenue | $412,300 | $396,500 |',
    '| Gross margin | 27.4% | 27.1% |',
    '| Fill rate | 96.2% | 95.6% |',
    '| Orders | 223 | 214 |',
    '',
    '## Highlights',
    '- Tidewater Hardware onboarded, first order next week.',
    '- Marine paint backorder cleared with 9 dealers updated.',
    '',
    '## Watch',
    '- DSO at 41 days, goal is under 38.',
    '- Sandpiper Outfitters has been quiet for 6 weeks.',
    '',
  ].join('\n'), 'ledger', 24 * 2);

  add('08 - QA-and-Monitoring/README.md', '# QA and Monitoring\n\nDemo data (fictional). Heartbeats and session logs.\n', 'marlin', 24 * 30);
  for (const a of AGENTS.slice(0, 5)) {
    add('08 - QA-and-Monitoring/Logs/' + a.name + '/' + stamp(now - 26 * HOUR) + '-session.md', [
      '# Session log: ' + a.name,
      '',
      '**Demo data (fictional).**',
      '',
      '- **Agent:** ' + a.name + ' (' + a.role + ')',
      '- **What changed:** worked the ' + a.job + ' routine and updated the task board.',
      '- **Rollback:** nothing to roll back, notes only.',
      '- **Follow-ups:** see the task board.',
      '',
    ].join('\n'), a.key, 26);
  }

  return { docs, T, week };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
function seed(store, nowMs) {
  const now = nowMs || Date.now();
  const r = rng(20270101);
  store.db.transaction(() => {
    const { docs, T } = buildDocs(now);
    for (const d of docs) {
      put(store, d.p, d.content, d.agent, d.ts);
      activity(store, d.agent, 'write', d.p, d.ts);
    }

    // Hourly check-ins for the last 5 days.
    writeHeartbeats(store, now, 5 * 24, () => true);

    // One open issue and one handled one, so the alerts view has something real to show.
    const anchor = AGENTS.find(a => a.key === 'anchor');
    const alertAt = now - 3 * HOUR;
    put(store, HB_ROOT + anchor.machine + '/' + anchor.name + '/NEEDS-ATTENTION-' + stamp(alertAt) + '-supplier-feed.md', [
      '---',
      'agent: anchor',
      'job: inventory-level-check',
      'status: needs-attention',
      'issue: Harbor Marine Paint Co. delivery date feed has not updated in 2 days. 3 SKUs may ship late.',
      '---',
      '## Needs attention: supplier delivery dates',
      '',
      'The supplier portal still shows last week\'s dates for 3 paint SKUs. I cannot confirm when they ship.',
      '',
      '**Need from a person:** call the supplier rep and confirm the dates, then tell Beacon so dealers can be updated (SOP-003).',
      '',
    ].join('\n'), 'anchor', alertAt);
    activity(store, 'anchor', 'write', HB_ROOT + anchor.machine + '/' + anchor.name + '/NEEDS-ATTENTION-' + stamp(alertAt) + '-supplier-feed.md', alertAt);
    const oldAt = now - 2 * DAY;
    put(store, HB_ROOT + 'Harbor-Cloud/Beacon/HANDLED-' + stamp(oldAt) + '-queue-backlog.md', [
      '---',
      'agent: beacon',
      'job: support-queue-sweep',
      'status: handled',
      'issue: Support queue grew past 25 open tickets overnight.',
      'resolved: true',
      'resolved_by: support lead',
      '---',
      '## Handled: queue backlog',
      '',
      'Queue passed 25 open tickets. The support lead added a second pass in the morning and the queue cleared by noon.',
      '',
    ].join('\n'), 'beacon', oldAt);

    // Activity: reads, searches and the odd write, spread over the last 3 days.
    const readable = ['00 - Home/Goals 2027.md', '01 - SOPs/SOP-001 Customer Quote Turnaround.md', '01 - SOPs/SOP-002 Returns and RMA.md',
      '03 - Agents/Coordination/Task Board.md', '04 - Accounts/Pelican Bay Marine.md', '05 - Research/Competitor pricing check.md',
      '00 - Home/Decisions Log.md', '02 - Projects/Automated Reorder Points/LOG.md'];
    for (let i = 0; i < 160; i++) {
      const a = pick(r, AGENTS);
      const ts = now - Math.floor(r() * 3 * DAY);
      const op = r() < 0.12 ? 'search' : 'read';
      activity(store, a.key, op, op === 'search' ? null : pick(r, readable), ts);
    }
  })();
  store.stats();
  return { docs: store.stats().documents };
}

function refresh(store, nowMs) {
  const now = nowMs || Date.now();
  store.db.transaction(() => {
    writeHeartbeats(store, now, 6, () => true);
    const r = rng(Math.floor(now / 60000));
    const readable = ['03 - Agents/Coordination/Task Board.md', '01 - SOPs/SOP-001 Customer Quote Turnaround.md', '00 - Home/Goals 2027.md', '04 - Accounts/Sandpiper Outfitters.md'];
    for (let i = 0; i < 3; i++) activity(store, pick(r, AGENTS).key, 'read', pick(r, readable), now - int(r, 0, 4) * 60000);
  })();
}

module.exports = { seed, refresh, AGENTS };
