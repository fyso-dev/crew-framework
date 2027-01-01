
/*__MARKDOWN__*/
/*__PLAN_DIAGRAMS__*/
/*__TICKET_STATUS__*/
/*__FACTORY_CARD__*/
/*__COSTS_SUMMARY__*/
/*__CONVERSATIONS__*/
/*__OPERATOR_CHAT__*/
const etendo = document.documentElement.dataset.ui === 'etendo';
if (etendo) document.querySelector('#sessions-heading').textContent = 'Tus sesiones';
document.querySelector('#project-role-method').hidden = etendo;
const sessions = document.querySelector('#sessions');
const attentionList = document.querySelector('#attention-list');
const attentionAll = document.querySelector('#attention-all');
const attentionShown = 5;      // tickets needing attention listed before "Ver todos"
let attentionOpen = false, sidebarSignature;
attentionAll.onclick = () => { attentionOpen = !attentionOpen; render(); };
const globalUi = document.documentElement.dataset.globalUi !== undefined;
const projectPath = globalUi ? location.pathname : '';
const projectPicker = globalUi ? document.querySelector('.project-picker') : null;
if (projectPicker) {
  document.addEventListener('pointerdown', event => {
    if (!projectPicker.contains(event.target)) projectPicker.open = false;
  });
  projectPicker.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !projectPicker.open) return;
    projectPicker.open = false;
    projectPicker.querySelector('summary').focus();
  });
}
const addProject = globalUi ? document.querySelector('#crew-add-project') : null;
addProject?.addEventListener('submit', async event => {
  event.preventDefault();
  const path = addProject.querySelector('input').value.trim();
  const status = addProject.querySelector('[role="status"]');
  const button = addProject.querySelector('button');
  button.disabled = true;
  status.textContent = '';
  try {
    const response = await fetch('/projects', {
      method:'POST', headers:{'Content-Type':'application/json','X-Crew-Request':'add-project'},
      body:JSON.stringify({path}),
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    location.assign(result.url);
  } catch (error) {
    status.textContent = error.message || 'No se pudo agregar el proyecto.';
  } finally { button.disabled = false; }
});
const feed = document.querySelector('#feed');
const timeline = document.querySelector('#timeline');
const activity = document.querySelector('#activity');
const conversationRole = document.querySelector('#conversation-role');
const threadPane = document.querySelector('#thread-pane');
const threadBack = document.querySelector('#thread-back');
const nativeHeading = document.querySelector('#native-heading');
const openSupervisor = document.querySelector('#open-supervisor');
const switchSupervisor = document.querySelector('#switch-supervisor');
const nativeFeed = document.querySelector('#native-feed');
const nativeTimeline = document.querySelector('#native-timeline');
const connection = document.querySelector('#connection');
const live = document.querySelector('#live');
function ticketFromUrl() {
  const value = new URLSearchParams(location.hash.slice(1)).get('ticket') ?? '';
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value) ? value : '';
}
function sessionFromUrl() {
  const id = new URLSearchParams(location.hash.slice(1)).get('session') ?? '';
  if (id === 'supervisor' && !etendo && ticketFromUrl()) return id;
  if (ticketFromUrl() && /^factory:flow-[a-f0-9]{8}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:(?:scope|plan|approval|file|check|review):[1-9][0-9]*$/.test(id)) return id;
  return /^[a-f0-9-]{36}$/i.test(id) ? id : '';
}
let optimization = {reports:[]};
let all = [], usage = {}, limits = [], changes = [], instructions = {}, files = {purpose:null, roles:{}}, selected = ticketFromUrl(), chosenSession = sessionFromUrl();
const lastThreads = new Map();
// Static sidebar order: the earliest start ever seen per session. The event window slides (cap, polling), so a
// start only ever moves earlier, never later, and is kept in localStorage across reloads.
const sessionStarts = new Map();
let sessionStartsKey = '', sessionStartsDirty = false;
let followThread = false;
// The conversation the page picked by itself for that ticket, until the person makes it theirs.
let pickedThread = '';
let roleChoice = '', roleOptions = '', hasLoaded = false;
live.checked = new URLSearchParams(location.hash.slice(1)).get('live') !== '0';
let progressData = [];
let archived = [];             // sessions hidden from this project's page: {session, at, active}
let reviewQueue = [];
let closedTickets = new Set();   // archived from the review queue: load() drops their queue, events and progress
let queueControl = null;
let worktreeReady = null;   // Etendo tickets a launch accepts (feed); null until known
let placements = {};        // sessionId -> {ticket,state,path,source}: where each observed session really ran
let taskLocks = [];         // shared task locks with their proven liveness (Etendo feed)
let operatorReady = null;   // tickets with a usable worktree, from the feed; null until the first feed answer
let queueFeedback = "";
const taskFeedback = Object.create(null);
function improvementView() {
  return new URLSearchParams(location.hash.slice(1)).get('view') === 'improve';
}
function progressView() {
  return new URLSearchParams(location.hash.slice(1)).get('view') === 'progress';
}
function catalogView() {
  return new URLSearchParams(location.hash.slice(1)).get('view') === 'crew';
}
function projectStatusView() {
  return new URLSearchParams(location.hash.slice(1)).get('view') === 'project-status';
}

function factoryConfigurationView() {
  return document.documentElement.dataset.observer === undefined &&
    new URLSearchParams(location.hash.slice(1)).get('view') === 'factory-configuration';
}
