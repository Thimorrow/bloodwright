const $ = selector => document.querySelector(selector);
const main = $('main'), sidebar = $('aside'), display = $('#display'), feedback = $('textarea');
const take = $('#take'), submit = $('#submit'), cancel = $('#cancel');
let session, job, busy = false, frames = [], previousState;

async function post(path, data, binary = false) {
  const response = await fetch(path, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(data)});
  if (!response.ok) throw Error(await response.text());
  return binary ? response.blob() : response.json();
}

async function run(action) {
  if (busy) return;
  busy = true;
  $('[role=alert]').textContent = '';
  submit.disabled = cancel.disabled = take.disabled = true;
  sidebar.inert = true;
  try { await action(); }
  catch (error) {
    if (error.name !== 'AbortError') $('[role=alert]').textContent = error.message;
  } finally {
    busy = sidebar.inert = submit.disabled = cancel.disabled = false;
    take.disabled = !session;
  }
}

function button(label, action) {
  const element = document.createElement('button');
  element.textContent = label;
  element.onclick = action;
  return element;
}

function edit(frame) {
  const overlay = document.createElement('div');
  overlay.className = 'annotate-overlay';
  const canvas = document.createElement('canvas');
  canvas.className = 'annotate-modal-image';
  canvas.width = frame.image.naturalWidth;
  canvas.height = frame.image.naturalHeight;
  const ctx = canvas.getContext('2d');
  const input = document.createElement('textarea');
  input.className = 'annotations-textarea';
  input.placeholder = 'Describe this area and press Enter';
  input.hidden = true;
  let start, draft;
  function paint() {
    ctx.drawImage(frame.image, 0, 0);
    ctx.strokeStyle = ctx.fillStyle = '#e52b43';
    ctx.lineWidth = Math.max(2, canvas.width / 400);
    ctx.font = 'bold 16px sans-serif';
    for (const [i, mark] of [...frame.marks, draft].entries()) {
      if (!mark) continue;
      ctx.strokeRect(mark.x, mark.y, mark.width, mark.height);
      ctx.fillText(String(i + 1), mark.x + 4, mark.y + 18);
    }
  }
  function point(event) {
    const rect = canvas.getBoundingClientRect();
    const scale = (value, size) => Math.round(Math.max(0, Math.min(1, value)) * size);
    return {x:scale((event.clientX - rect.left) / rect.width, canvas.width),
      y:scale((event.clientY - rect.top) / rect.height, canvas.height)};
  }
  function commit() {
    if (draft && input.value.trim()) frame.marks.push({...draft, text:input.value.trim()});
    start = draft = undefined;
    input.hidden = true;
    input.value = '';
    paint();
  }
  canvas.onpointerdown = event => {
    if (event.button || !event.isPrimary) return;
    commit();
    start = point(event);
    canvas.setPointerCapture(event.pointerId);
  };
  canvas.onpointermove = event => {
    if (!start || !event.isPrimary) return;
    const {x, y} = point(event);
    draft = {x:Math.min(start.x, x), y:Math.min(start.y, y), width:Math.abs(start.x-x), height:Math.abs(start.y-y)};
    paint();
  };
  canvas.onpointerup = event => {
    if (!start || !event.isPrimary) return;
    canvas.onpointermove(event);
    start = undefined;
    if (!draft.width || !draft.height) return commit();
    input.hidden = false;
    input.focus();
  };
  canvas.onpointercancel = commit;
  input.onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      commit();
    }
    if (event.key === 'Escape') { input.value = ''; commit(); }
  };
  const controls = document.createElement('div');
  controls.className = 'row';
  controls.append('Drag to mark an area', button('Undo', () => {
    if (!draft) frame.marks.pop();
    input.value = '';
    commit();
  }), button('Done annotating', () => {
    commit();
    frame.png = canvas.toDataURL('image/png').split(',')[1];
    overlay.remove();
    render();
  }));
  paint();
  overlay.append(controls, canvas, input);
  main.append(overlay);
}

function render() {
  sidebar.hidden = !frames.length;
  main.setAttribute('aria-label', frames.length ? 'Dashboard: annotate' : 'Dashboard');
  take.textContent = frames.length ? 'Add screenshot' : 'Take screenshot';
  $('#download').hidden = !!job || !window.showSaveFilePicker;
  $('#destination').textContent = job ? 'Send to CLI' : 'Export feedback ZIP';
  $('#thumbs').replaceChildren();
  frames.forEach((frame, i) => {
    const row = document.createElement('section');
    const open = button('', () => edit(frame));
    const thumb = new Image();
    thumb.className = 'annotate-sidebar-thumb';
    thumb.src = 'data:image/png;base64,' + frame.png;
    thumb.alt = 'Screenshot ' + (i + 1);
    open.append(thumb);
    const remove = button('×', () => {
      if (frames.length === 1) return cancel.click();
      frames.splice(i, 1);
      render();
    });
    remove.className = 'annotate-sidebar-thumb-remove';
    remove.setAttribute('aria-label', 'Remove screenshot ' + (i + 1));
    row.append(open, remove);
    const notes = document.createElement('ol');
    for (const mark of frame.marks) {
      const item = document.createElement('li');
      item.textContent = mark.text;
      notes.append(item);
    }
    $('#thumbs').append(row, notes);
  });
}

function reset() {
  $('.annotate-overlay')?.remove();
  job = undefined;
  frames = [];
  feedback.value = '';
  render();
}

async function capture(annotate) {
  const frame = await post('/capture', {session, tab:main.dataset.tab});
  const image = new Image();
  image.src = 'data:image/png;base64,' + frame.png;
  await image.decode();
  display.src = image.src;
  display.hidden = false;
  if (annotate) {
    Object.assign(frame, {image, marks:[]});
    frames.push(frame);
    render();
    edit(frame);
  }
}

take.onclick = () => run(() => capture(true));
cancel.onclick = () => run(async () => {
  if (job) await post('/finish', {id:job.id});
  reset();
});
submit.onclick = () => save(true);
$('#download').onclick = () => save(false);
function save(pick) {
  return run(async () => {
    const collection = {frames:frames.map(({image, ...frame}) => frame), feedback:feedback.value};
    if (job) await post('/finish', {id:job.id, collection});
    else {
      const suggestedName = 'feedback.zip';
      const handle = pick && window.showSaveFilePicker && await window.showSaveFilePicker({suggestedName});
      const blob = await post('/export', collection, true);
      if (handle) {
        const stream = await handle.createWritable();
        try { await stream.write(blob); await stream.close(); }
        catch (error) { await stream.abort().catch(() => {}); throw error; }
      } else {
        const link = document.createElement('a');
        link.download = suggestedName;
        link.href = URL.createObjectURL(blob);
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      }
    }
    reset();
  });
}

function sessions(names) {
  $('nav').replaceChildren();
  for (const name of names) {
    const region = document.createElement('section');
    region.setAttribute('aria-label', 'Session ' + name);
    const option = button(name, () => run(async () => {
      if (frames.length || job) return;
      delete main.dataset.tab;
      session = name;
      sessions(names);
      await capture(false);
    }));
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(session === name));
    region.append(option);
    $('nav').append(region);
  }
}

async function poll() {
  try {
    const state = await post('/state', {});
    if (busy) return;
    if (job && job.id !== state.job?.id) reset();
    if (frames.length) return;
    const key = JSON.stringify(state);
    if (previousState === key) return;
    previousState = key;
    job = state.job;
    if (job) delete main.dataset.tab;
    const requested = main.dataset.capture;
    delete main.dataset.capture;
    session = job?.session ?? [requested, session, state.initialSession].find(name => state.sessions.includes(name)) ?? state.sessions[0];
    sessions(state.sessions);
    display.hidden = true;
    take.disabled = !session;
    if (session) await run(() => capture(!!job || requested === session));
  } catch (error) {
    $('[role=alert]').textContent = error.message;
  } finally { setTimeout(poll, 350); }
}
poll();
