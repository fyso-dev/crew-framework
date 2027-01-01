
const supervisorForm = document.querySelector('#supervisor-form');
const supervisorDraft = document.querySelector('#supervisor-draft');
const questionList = document.querySelector('#supervisor-questions');
const questionFeedback = document.querySelector('#supervisor-feedback');
const sendQuestion = document.querySelector('#send-question');
const questionsByTicket = new Map();
let questionTicket = '', questionSignature = '';

function renderQuestions(ticket) {
  if (document.documentElement?.dataset?.observer !== undefined) return;
  supervisorForm.hidden = !ticket;
  if (ticket !== questionTicket) {
    questionTicket = ticket;
    if (ticket && !questionsByTicket.has(ticket)) questionsByTicket.set(ticket,{
      draft:'', questions:[], retries:new Map(), revision:0, checkedAt:0,
    });
    supervisorDraft.value = questionsByTicket.get(ticket)?.draft ?? '';
  }
  const state = questionsByTicket.get(ticket);
  const questions = state?.questions ?? [];
  const signature = JSON.stringify([ticket,questions]);
  if (signature !== questionSignature) {
    questionSignature = signature;
    questionList.hidden = !questions.length;
    questionList.replaceChildren(...questions.map(question => {
      const row = element('li');
      const delivered = question.status === 'delivered';
      row.append(element('span',delivered ? 'Entregada' : 'Para el próximo turno','pill sm ' + (delivered ? 'ok' : 'soft')),question.text);
      return row;
    }));
    questionList.scrollTop = questionList.scrollHeight;
  }
  const feedback = state?.sending ? 'Enviando…' : state?.sendError ||
    (state?.readError ? 'No se pudieron cargar las preguntas.' : '');
  if (questionFeedback.textContent !== feedback) questionFeedback.textContent = feedback;
  sendQuestion.setAttribute('aria-disabled', String(!state?.draft.trim() || state.draft.trim().length > 2000 || !!state.sending));
}

async function requestQuestions(path, options) {
  const response = await fetch(path,{...options, cache:'no-store', signal:AbortSignal.timeout(10000)});
  if (!response.ok) throw new Error();
  const {questions} = await response.json();
  if (!Array.isArray(questions)) throw new Error();
  return questions;
}

async function refreshQuestions() {
  const ticket = questionTicket;
  const state = questionsByTicket.get(ticket);
  if (!state || state.reading || state.sending || (state.checkedAt && Date.now() - state.checkedAt < 10000)) return;
  state.reading = true;
  state.checkedAt = Date.now();
  const revision = state.revision;
  try {
    const questions = await requestQuestions('questions?' + new URLSearchParams({ticket}));
    if (state.revision === revision) {
      state.questions = questions;
      state.readError = false;
    }
  } catch {
    if (state.revision === revision) state.readError = true;
  } finally {
    state.reading = false;
    if (questionTicket === ticket) renderQuestions(ticket);
  }
}

supervisorDraft.oninput = () => {
  const state = questionsByTicket.get(questionTicket);
  if (!state) return;
  state.draft = supervisorDraft.value;
  state.sendError = '';
  renderQuestions(questionTicket);
};

supervisorForm.onsubmit = async event => {
  event.preventDefault();
  const ticket = questionTicket;
  const state = questionsByTicket.get(ticket);
  if (!state || state.sending) return;
  const draft = state.draft;
  const text = draft.trim();
  if (!text || text.length > 2000) return;
  state.sending = true;
  state.revision++;
  renderQuestions(ticket);
  try {
    const id = state.retries.get(text) ?? crypto.randomUUID();
    state.retries.set(text,id);
    state.questions = await requestQuestions('questions',{
      method:'POST', headers:{'Content-Type':'application/json','X-Crew-Request':'supervisor'},
      body:JSON.stringify({ticket,text,id}),
    });
    state.checkedAt = Date.now();
    state.readError = false;
    state.sendError = '';
    state.retries.delete(text);
    if (state.draft === draft) {
      state.draft = '';
      if (questionTicket === ticket) supervisorDraft.value = '';
    }
  } catch {
    state.sendError = 'No se pudo enviar. Puedes reintentar.';
  } finally {
    state.sending = false;
    if (questionTicket === ticket) renderQuestions(ticket);
  }
};
