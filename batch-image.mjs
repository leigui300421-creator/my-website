import { compilePairSteps, compileSteps, imageExtension, matchImagePairs, numericSuffix, numpyBlob, operations } from './batch-image-core.mjs';

const byId = id => document.getElementById(id);
const sessionKey = 'my-website:batch-image:unlocked';
const pageSize = 8;
const collator = new Intl.Collator('zh-CN', { numeric: true });
const formatter = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 8, useGrouping: false });
const number = value => {
  if (!Number.isFinite(value)) return '—';
  const magnitude = Math.abs(value);
  return magnitude >= 1e8 || (magnitude > 0 && magnitude < 1e-5) ? value.toExponential(6) : formatter.format(value);
};
const count = value => value.toLocaleString('zh-CN');

let files = [];
const groups = new Map();
let nextGroup = 1;
let activeGroup = null;
let selected = [];
let reference = null;
let listPage = 0;
const regularSteps = [{ operation: 'mean', input: '全部' }];
const pairedSteps = [{ operation: 'subtract', input: '左图, 右图' }];
let steps = regularSteps;
const pairing = () => steps === pairedSteps;
let choosingArchive = false;
let job = null;
let source = null;
let result = null;
let outputs = [];
let view = 'result';
let coordinate = null;
let curveData = null;
let dragStep = null;
let ingestQueue = Promise.resolve();

function unlock(focus) {
  byId('gate').hidden = true;
  byId('workspace').hidden = false;
  if (focus) byId('app-title').focus();
}

byId('access-form').addEventListener('submit', event => {
  event.preventDefault();
  const password = byId('access-password');
  if (password.value !== '123456') {
    byId('access-error').textContent = '密码不正确，请重试。';
    password.setAttribute('aria-invalid', 'true');
    password.select();
    return;
  }
  try { sessionStorage.setItem(sessionKey, 'ok'); } catch {}
  event.target.reset();
  unlock(true);
});
byId('access-password').addEventListener('input', event => {
  event.target.removeAttribute('aria-invalid');
  byId('access-error').textContent = '';
});
try { if (sessionStorage.getItem(sessionKey) === 'ok') unlock(false); } catch {}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, className, text, action) {
  const node = element('button', className, text);
  node.type = 'button';
  node.setAttribute('aria-label', label);
  node.title = label;
  node.addEventListener('click', action);
  return node;
}

function showNotice(message = '', error = false) {
  const target = byId('pipeline-message');
  target.hidden = !message;
  target.textContent = message;
  target.classList.toggle('error', error);
}

function optionalNumber(id) {
  const value = byId(id).value;
  return value === '' ? null : Number(value);
}

const filterIds = ['sort-order', 'select-start', 'select-count', 'number-min', 'number-max', 'include-folders'];

function defaultFilters(indices) {
  return {
    'sort-order': 'number', 'select-start': '1', 'select-count': '', 'number-min': '', 'number-max': '',
    'include-folders': !indices.some(index => !files[index].nested),
  };
}

function showGroupFilters() {
  const filters = groups.get(activeGroup)?.filters;
  if (!filters) return;
  for (const id of filterIds) {
    if (id === 'include-folders') byId(id).checked = filters[id];
    else byId(id).value = filters[id];
  }
}

function qualifiedPath(index) {
  const entry = files[index];
  return `组${entry.group}/${entry.path}`;
}

function inputsForSelection(group) {
  const order = group.filters['sort-order'];
  const byNumber = order.startsWith('number');
  const direction = order.endsWith('desc') ? -1 : 1;
  return [...group.indices].sort((a, b) => {
    const first = files[a], second = files[b];
    if (byNumber && first.suffix !== null && second.suffix !== null && first.suffix !== second.suffix) return (first.suffix - second.suffix) * direction;
    if (byNumber && (first.suffix === null) !== (second.suffix === null)) return first.suffix === null ? 1 : -1;
    return direction * collator.compare(first.path, second.path);
  });
}

function renderFiles() {
  const group = groups.get(activeGroup);
  const ordered = group ? inputsForSelection(group) : [];
  const start = Math.max(0, Math.floor(optionalNumber('select-start') ?? 1) - 1);
  const limit = optionalNumber('select-count');
  const minimum = optionalNumber('number-min');
  const maximum = optionalNumber('number-max');
  const scope = ordered.filter(index => byId('include-folders').checked || !files[index].nested);
  const scopeSet = new Set(scope);
  const localSelection = scope.filter(index => {
    const entry = files[index];
    if (!entry.checked) return false;
    if (minimum !== null && (entry.suffix === null || entry.suffix < minimum)) return false;
    if (maximum !== null && (entry.suffix === null || entry.suffix > maximum)) return false;
    return true;
  }).slice(start, limit === null ? undefined : start + Math.max(0, Math.floor(limit)));
  if (group) group.selected = localSelection;
  selected = Array.from(groups.values()).flatMap(item => item.selected);
  const ranks = new Map(localSelection.map((index, rank) => [index, rank + 1]));
  // Show subfolder files in the list so they can be previewed or picked as a reference.
  const rows = [...scope, ...ordered.filter(index => !scopeSet.has(index))];
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  listPage = Math.min(listPage, pages - 1);
  const list = byId('file-list');
  list.replaceChildren();
  for (const index of rows.slice(listPage * pageSize, (listPage + 1) * pageSize)) {
    const entry = files[index];
    const row = element('div', 'file-row');
    row.classList.toggle('highlight', source?.index === index);
    const checked = element('input');
    checked.type = 'checkbox';
    checked.checked = entry.checked && scopeSet.has(index);
    checked.disabled = !scopeSet.has(index);
    checked.setAttribute('aria-label', `纳入图片 ${entry.path}`);
    checked.addEventListener('change', () => {
      entry.checked = checked.checked;
      refreshSelection();
      list.querySelector(`[data-file-id="${index}"] input[type=checkbox]`)?.focus();
    });
    const prefix = ranks.has(index) ? `${ranks.get(index)}. ` : '';
    const open = button(`预览 ${entry.path}`, 'text-button file-name', prefix + entry.path, () => previewFile(index));
    const setReference = button(`设为参考图 ${entry.path}`, 'file-reference', '参考', () => {
      reference = reference === index ? null : index;
      renderFiles();
      list.querySelector(`[data-file-id="${index}"] .file-reference`)?.focus();
    });
    setReference.setAttribute('aria-pressed', String(index === reference));
    const weight = element('input');
    weight.type = 'number';
    weight.min = '0';
    weight.step = 'any';
    weight.value = entry.weight;
    weight.title = `权重 · ${entry.path}`;
    weight.setAttribute('aria-label', `权重 ${entry.path}`);
    weight.addEventListener('change', () => {
      const value = weight.valueAsNumber;
      if (Number.isFinite(value) && value >= 0) entry.weight = value;
      else weight.value = entry.weight;
    });
    row.dataset.fileId = index;
    row.append(checked, open, weight, setReference);
    list.append(row);
  }
  byId('files-prev').disabled = listPage === 0;
  byId('files-next').disabled = listPage >= pages - 1;
  byId('selected-count').textContent = `${count(selected.length)} 张已选`;
  byId('file-controls').hidden = !group;
  byId('clear-group').disabled = !ordered.length;
  byId('empty-group').hidden = !group || Boolean(ordered.length);
  byId('file-pager').hidden = !ordered.length;
  const groupSelect = byId('group-select');
  groupSelect.replaceChildren(...Array.from(groups, ([id, item]) => {
    const option = element('option', '', `组${id} · ${item.name}（${count(item.selected.length)} 张已选）`);
    option.value = id;
    return option;
  }));
  groupSelect.value = activeGroup ?? '';
  if (pairing()) renderPairGroups();
  byId('file-pagination').textContent = `第 ${listPage + 1} / ${pages} 页`;
  const nested = ordered.length - ordered.filter(index => !files[index].nested).length;
  byId('file-meta').textContent = `本组 ${count(ordered.length)} 张${nested ? `，含子目录 ${count(nested)} 张` : ''}`;
  byId('reference-name').textContent = reference === null ? '未选择' : qualifiedPath(reference);
  byId('clear-reference').hidden = reference === null;
  updateButtons();
}

function refreshSelection() {
  renderFiles();
  clearCurve();
}

function activateGroup(id) {
  activeGroup = id;
  listPage = 0;
  showGroupFilters();
  refreshSelection();
}

function appendGroups(batches) {
  let added = 0;
  for (const { name, entries, targetGroup } of batches) {
    const seen = new Set();
    const images = [];
    for (const { path, file } of entries) {
      if (!imageExtension.test(path)) continue;
      const key = `${path}\0${file.size}\0${file.lastModified}`;
      if (seen.has(key)) continue;
      seen.add(key);
      images.push({ file, path, nested: path.includes('/'), suffix: numericSuffix(path), checked: true, weight: 1 });
    }
    if (!images.length) continue;
    const matchesEmptyGroup = group => group?.name === name && !group.indices.length;
    let id;
    if (targetGroup !== undefined) {
      if (matchesEmptyGroup(groups.get(targetGroup))) id = targetGroup;
    } else {
      id = matchesEmptyGroup(groups.get(activeGroup)) ? activeGroup
        : Array.from(groups).find(([, group]) => matchesEmptyGroup(group))?.[0];
    }
    id ??= nextGroup++;
    const indices = images.map((_, index) => files.length + index);
    files = files.concat(images.map(image => ({ ...image, group: id })));
    const filters = defaultFilters(indices);
    const group = { name, indices, filters, selected: [] };
    groups.set(id, group);
    activateGroup(id);
    added++;
  }
  if (!added) {
    showNotice('没有找到支持的图片文件。', true);
    return null;
  }
  showNotice(`已导入 ${added} 组图片。`);
  return activeGroup;
}

function resetSelection() {
  const group = groups.get(activeGroup);
  group.filters = defaultFilters(group.indices);
  for (const index of group.indices) files[index].checked = true;
  activateGroup(activeGroup);
}

function folderBatches(entries) {
  const roots = new Map();
  for (const { path, file } of entries) {
    const separator = path.indexOf('/');
    const root = separator === -1 ? '单独图片' : path.slice(0, separator);
    if (!roots.has(root)) roots.set(root, []);
    roots.get(root).push({ path: path.slice(separator + 1), file });
  }
  return Array.from(roots, ([name, entries]) => ({ name, entries }));
}

function enqueueImport(read) {
  ingestQueue = ingestQueue.then(read).then(appendGroups).catch(error => {
    showNotice(`读取文件夹失败：${error.message}`, true);
  });
}

const dropzone = byId('dropzone');
async function walkEntry(entry, parent = '') {
  const path = parent + entry.name;
  if (entry.isFile) return [{ file: await new Promise((resolve, reject) => entry.file(resolve, reject)), path }];
  const reader = entry.createReader();
  const children = [];
  while (true) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) break;
    children.push(...batch);
  }
  const files = [];
  for (const child of children) files.push(...await walkEntry(child, path + '/'));
  return files;
}
dropzone.addEventListener('dragover', event => {
  event.preventDefault();
  dropzone.classList.add('dragging');
});
dropzone.addEventListener('dragleave', event => {
  if (!dropzone.contains(event.relatedTarget)) dropzone.classList.remove('dragging');
});
dropzone.addEventListener('drop', event => {
  event.preventDefault();
  dropzone.classList.remove('dragging');
  const entries = Array.from(event.dataTransfer.items, item => item.webkitGetAsEntry?.()).filter(Boolean);
  const fallback = Array.from(event.dataTransfer.files, file => ({ file, path: file.webkitRelativePath || file.name }));
  if (!entries.length) { enqueueImport(() => folderBatches(fallback)); return; }
  enqueueImport(async () => {
    const batches = [];
    const looseFiles = [];
    for (const entry of entries) {
      const list = await walkEntry(entry);
      if (entry.isDirectory) batches.push(...folderBatches(list));
      else looseFiles.push(...list);
    }
    return [...batches, ...folderBatches(looseFiles)];
  });
});
[ ['choose-folder', 'folder-input'], ['choose-files', 'file-input'] ].forEach(([trigger, input]) => {
  byId(trigger).addEventListener('click', () => byId(input).click());
  byId(input).addEventListener('change', event => {
    const entries = Array.from(event.target.files, file => ({ file, path: file.webkitRelativePath || file.name }));
    event.target.value = '';
    if (entries.length) enqueueImport(() => folderBatches(entries));
  });
});
for (const id of filterIds) {
  byId(id).addEventListener('input', () => {
    const control = byId(id);
    groups.get(activeGroup).filters[id] = id === 'include-folders' ? control.checked : control.value;
    listPage = 0;
    refreshSelection();
  });
}
byId('group-select').addEventListener('change', event => activateGroup(Number(event.target.value)));
function releaseGroupFiles(group) {
  const removed = new Set(group.indices);
  if (job && group.indices.some(index => job.inputs.has(index))) cancelJob(false);
  if (removed.has(reference)) reference = null;
  if (removed.has(source?.index)) {
    source = null;
    if (view === 'source') coordinate = null;
  }
  files = files.map((entry, index) => removed.has(index) ? null : entry);
  group.indices = [];
  group.selected = [];
}

byId('clear-group').addEventListener('click', () => {
  const group = groups.get(activeGroup);
  if (!group?.indices.length) return;
  releaseGroupFiles(group);
  activateGroup(activeGroup);
  renderViewer();
  byId('group-select').focus();
  showNotice(`已清空组${activeGroup}的图片。`);
});
byId('remove-group').addEventListener('click', () => {
  const group = groups.get(activeGroup);
  if (!group) return;
  releaseGroupFiles(group);
  groups.delete(activeGroup);
  activateGroup(groups.keys().next().value ?? null);
  renderViewer();
});
byId('image-page').addEventListener('change', () => {
  source = null;
  clearCurve();
  renderViewer();
  renderFiles();
});
byId('reset-selection').addEventListener('click', resetSelection);
byId('files-prev').addEventListener('click', () => { listPage--; renderFiles(); });
byId('files-next').addEventListener('click', () => { listPage++; renderFiles(); });
byId('clear-reference').addEventListener('click', () => { reference = null; renderFiles(); });

function parseWeightCsv(text) {
  const rows = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/).filter(line => line.trim());
  const output = new Map();
  for (const [index, line] of rows.entries()) {
    const match = line.match(/^\s*(?:"((?:[^"]|"")*)"|([^,]+)),\s*([^,]+)\s*$/);
    const path = (match?.[1]?.replace(/""/g, '"') ?? match?.[2]?.trim())?.replaceAll('\\', '/');
    const field = match?.[3]?.trim();
    if (index === 0 && /^(weight|权重)$/i.test(field)) continue;
    const weight = Number(field);
    if (!path || !field || !Number.isFinite(weight) || weight < 0) throw new Error(`CSV 第 ${index + 1} 行应为文件名和非负权重。`);
    output.set(path, weight);
  }
  return output;
}

byId('choose-weights').addEventListener('click', () => byId('weights-input').click());
byId('weights-input').addEventListener('change', async event => {
  const file = event.target.files[0];
  const importedFiles = files;
  event.target.value = '';
  if (!file) return;
  try {
    const weights = parseWeightCsv(await file.text());
    if (files !== importedFiles) return;
    const matches = new Map();
    for (const [index, entry] of files.entries()) {
      if (!entry) continue;
      const basename = entry.path.split('/').at(-1);
      for (const key of new Set([basename, entry.path, qualifiedPath(index)])) {
        if (!matches.has(key)) matches.set(key, []);
        matches.get(key).push(entry);
      }
    }
    let updated = 0;
    for (const [path, weight] of weights) {
      const entries = matches.get(path);
      if (entries?.length !== 1) continue;
      entries[0].weight = weight;
      updated++;
    }
    renderFiles();
    showNotice(`已应用 ${updated} 条权重。未匹配或文件名重复：${weights.size - updated} 条。`, updated === 0);
  } catch (error) { showNotice(error.message, true); }
});

function moveStep(from, to) {
  if (from === to || to < 0 || to >= steps.length) return;
  const [step] = steps.splice(from, 1);
  steps.splice(to, 0, step);
  renderSteps();
  byId('steps').children[to]?.querySelector('select')?.focus();
}

function renderPairGroups() {
  const ids = [...groups.keys()].map(String);
  const left = byId('pair-left');
  const right = byId('pair-right');
  const leftValue = ids.includes(left.value) ? left.value : ids[0];
  const rightValue = ids.includes(right.value) ? right.value : ids.find(id => id !== leftValue);
  for (const [select, value] of [[left, leftValue], [right, rightValue]]) {
    const blank = element('option', '', '请选择文件组');
    blank.value = '';
    select.replaceChildren(blank, ...Array.from(groups, ([id, group]) => {
      const option = element('option', '', `组${id} · ${group.name}（${count(group.selected.length)} 张已选）`);
      option.value = id;
      return option;
    }));
    select.value = value ?? '';
  }
}

const defaultInstructions = byId('step-instruction').textContent;
function changeCalculationMode() {
  steps = byId('calculation-mode').value === 'paired' ? pairedSteps : regularSteps;
  byId('pair-controls').hidden = !pairing();
  byId('pair-save-option').hidden = typeof window.showSaveFilePicker !== 'function';
  byId('step-instruction').textContent = pairing()
    ? '输入「左图, 右图」按从左到右的顺序计算。也可引用本对的「上一步」或「步骤1」。'
    : defaultInstructions;
  byId('run-label').textContent = pairing() ? '开始配对计算' : '开始计算';
  if (pairing()) renderPairGroups();
  renderSteps();
  updateButtons();
}

byId('calculation-mode').addEventListener('change', changeCalculationMode);
byId('pair-left').addEventListener('change', updateButtons);
byId('pair-right').addEventListener('change', updateButtons);

function renderSteps() {
  byId('steps').replaceChildren();
  for (const [index, step] of steps.entries()) {
    const row = element('div', 'step');
    const top = element('div', 'step-top');
    const number = element('span', 'step-number', index + 1);
    number.draggable = true;
    number.title = '拖动调整顺序';
    number.addEventListener('dragstart', event => {
      dragStep = index;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(index));
      row.classList.add('dragging');
    });
    number.addEventListener('dragend', () => {
      dragStep = null;
      row.classList.remove('dragging');
      document.querySelectorAll('.drop-target').forEach(node => node.classList.remove('drop-target'));
    });
    row.addEventListener('dragover', event => {
      if (dragStep === null || dragStep === index) return;
      event.preventDefault();
      row.classList.add('drop-target');
    });
    row.addEventListener('dragleave', event => {
      if (!row.contains(event.relatedTarget)) row.classList.remove('drop-target');
    });
    row.addEventListener('drop', event => {
      if (dragStep === null) return;
      event.preventDefault();
      const from = dragStep;
      dragStep = null;
      moveStep(from, index);
    });
    const operation = element('select');
    operation.setAttribute('aria-label', `步骤 ${index + 1} 运算`);
    for (const [value, text] of Object.entries(operations)) {
      const option = element('option', '', text);
      option.value = value;
      operation.append(option);
    }
    operation.value = step.operation;
    const up = button('上移步骤', '', '↑', () => moveStep(index, index - 1));
    const down = button('下移步骤', '', '↓', () => moveStep(index, index + 1));
    const remove = button('删除步骤', '', '×', () => { steps.splice(index, 1); renderSteps(); });
    up.disabled = index === 0;
    down.disabled = index === steps.length - 1;
    remove.disabled = steps.length === 1;
    top.append(number, operation, up, down, remove);
    const label = element('label', 'step-input');
    const input = element('input');
    input.value = step.input;
    input.placeholder = pairing() ? '例如 左图, 右图' : '例如 上一步, 参考图';
    input.spellcheck = false;
    input.setAttribute('aria-label', `步骤 ${index + 1} 输入`);
    input.addEventListener('input', () => { step.input = input.value; });
    label.append(element('span', '', '输入'), input);
    const settings = element('div', 'step-settings');
    const keepLabel = element('label', 'check');
    keepLabel.hidden = pairing();
    const keep = element('input');
    keep.type = 'checkbox';
    keep.checked = step.keep ?? true;
    keep.addEventListener('change', () => { step.keep = keep.checked; });
    keepLabel.append(keep, ' 保留结果');
    const binLabel = element('label', 'check');
    const bin = element('input');
    bin.type = 'checkbox';
    bin.checked = step.binning ?? false;
    binLabel.append(bin, ' 先合并每张输入');
    settings.append(keepLabel, binLabel);
    const binFields = element('div', 'field-grid step-binning');
    const factorLabel = element('label', '', '合并因子 A（A × A）');
    const factor = element('input');
    factor.type = 'number';
    factor.min = '1';
    factor.step = '1';
    factor.value = step.factor ?? '2';
    factor.addEventListener('input', () => { step.factor = factor.value; });
    factorLabel.append(factor);
    const modeLabel = element('label', '', '块内计算');
    const mode = element('select');
    for (const [value, text] of [['mean', '平均'], ['sum', '求和']]) {
      const option = element('option', '', text);
      option.value = value;
      mode.append(option);
    }
    mode.value = step.binMode ?? 'mean';
    mode.addEventListener('change', () => { step.binMode = mode.value; });
    modeLabel.append(mode);
    binFields.append(factorLabel, modeLabel);
    const details = element('p', 'quiet step-detail');
    const updateSettings = () => {
      const binOnly = step.operation === 'bin';
      binLabel.hidden = binOnly;
      binFields.hidden = !binOnly && !bin.checked;
      const formula = step.operation === 'deviation' ? 'σ = √[Σ(xᵢ − μ)² / N]'
        : step.operation === 'sampleDeviation' ? 's = √[Σ(xᵢ − μ)² / (N − 1)]' : '';
      details.textContent = [
        formula ? `${formula}。N 为该像素通道的有效样本数。` : '',
        !binFields.hidden ? '不能整除时居中裁边。多出 1 像素时裁到右侧或下侧。' : '',
      ].filter(Boolean).join(' ');
      details.hidden = !details.textContent;
    };
    bin.addEventListener('change', () => { step.binning = bin.checked; updateSettings(); });
    operation.addEventListener('change', () => {
      step.operation = operation.value;
      if (step.operation === 'bin' && ['全部', '左图, 右图'].includes(step.input)) {
        step.input = index ? '上一步' : pairing() ? '左图' : '1';
        input.value = step.input;
      }
      updateSettings();
    });
    updateSettings();
    row.append(top, label, settings, binFields, details);
    byId('steps').append(row);
  }
}

byId('add-step').addEventListener('click', () => {
  if (pairing()) steps.push({ operation: 'mean', input: '上一步' });
  else steps.push({ operation: reference === null ? 'mean' : 'subtract', input: reference === null ? '全部' : '上一步, 参考图' });
  renderSteps();
  byId('steps').lastElementChild.querySelector('select').focus();
});

function updateButtons() {
  const hasInputs = pairing() ? byId('pair-left').value && byId('pair-right').value : selected.length || reference !== null;
  byId('run').disabled = Boolean(job) || choosingArchive || !hasInputs;
  byId('cancel').hidden = !job;
  byId('running').hidden = !job;
  byId('view-source').disabled = !source;
  byId('view-result').disabled = !result;
  byId('load-curve').disabled = Boolean(job) || !selected.length || !coordinate;
  byId('download-data').disabled = !result;
  byId('download-task').disabled = !result;
  byId('download-pair-zip').hidden = !result?.zip;
  const reuse = byId('reuse-result');
  const added = Boolean(groups.get(result?.inputGroup)?.indices.length);
  reuse.hidden = !result || view !== 'result';
  reuse.disabled = !result || Boolean(result.addingInputs) || added;
  reuse.textContent = added ? `已加入组${result.inputGroup}`
    : result?.pairCount ? '全部配对结果加入文件组' : '当前结果加入文件组';
}

function pageNumber() {
  const value = Number(byId('image-page').value);
  if (!Number.isInteger(value) || value < 1) throw new Error('页或帧的编号必须是从 1 开始的整数。');
  return value - 1;
}

function startJob(type, payload, done) {
  if (job) return;
  if (location.protocol === 'file:') {
    showNotice('请通过网站地址或本地 HTTP 服务打开此页面。', true);
    return;
  }
  const worker = new Worker('./batch-image-worker.js', { name: 'batch-image' });
  const inputs = type === 'run' ? payload.steps.flatMap(step => step.operands
    .filter(operand => operand.file !== undefined).map(operand => operand.file))
    : type === 'paired' ? payload.pairs.flatMap(pair => pair.files)
      : type === 'curve' ? payload.indices : [payload.index];
  job = { worker, inputs: new Set(inputs) };
  showNotice();
  byId('progress').removeAttribute('value');
  byId('progress-label').textContent = type === 'run' || type === 'paired' ? '正在准备运算…' : '正在读取图片…';
  updateButtons();
  const finish = () => {
    worker.terminate();
    job = null;
    updateButtons();
  };
  worker.onmessage = ({ data }) => {
    if (job?.worker !== worker) return;
    if (data.type === 'progress') {
      byId('progress').max = data.total;
      byId('progress').value = data.done;
      byId('progress-label').textContent = `${data.phase} · ${data.done} / ${data.total}`;
      return;
    }
    finish();
    if (data.type === 'error') showNotice(data.message, true);
    else {
      try { done(data); } catch (error) { showNotice(error.message, true); }
    }
  };
  worker.onerror = event => {
    if (job?.worker !== worker) return;
    finish();
    showNotice(`后台处理失败：${event.message || '无法加载计算模块。'}`, true);
  };
  worker.onmessageerror = () => {
    if (job?.worker !== worker) return;
    finish();
    showNotice('无法读取后台任务的数据。', true);
  };
  try {
    worker.postMessage({ type, files: files.map((entry, index) => entry && { file: entry.file, path: qualifiedPath(index), weight: entry.weight }), ...payload });
  } catch (error) {
    finish();
    throw error;
  }
}

function cancelJob(announce = true) {
  if (!job) return;
  job.worker.terminate();
  job = null;
  if (announce) showNotice('任务已取消。');
  updateButtons();
}
byId('cancel').addEventListener('click', () => cancelJob());

function previewFile(index) {
  try {
    const page = pageNumber();
    if (job) { showNotice('请等待当前任务结束，或先取消任务。'); return; }
    startJob('preview', { page, index }, data => {
      source = { ...data, index, label: qualifiedPath(index) };
      view = 'source';
      renderFiles();
      renderViewer();
    });
  } catch (error) { showNotice(error.message, true); }
}

async function startPairJob(configured, page) {
  const left = Number(byId('pair-left').value), right = Number(byId('pair-right').value);
  if (left === right || !groups.has(left) || !groups.has(right)) throw new Error('请选择两个不同的文件组。');
  const pairs = matchImagePairs(groups.get(left).selected, groups.get(right).selected, files);
  const plan = compilePairSteps(configured);
  const record = {
    version: 2,
    mode: 'paired',
    time: new Date().toISOString(),
    page: page + 1,
    groups: [left, right].map(id => ({ id, name: groups.get(id).name })),
    pairs: pairs.map(pair => ({
      key: pair.key, files: pair.files.map(index => ({ path: qualifiedPath(index), weight: files[index].weight })),
      output: `result_${pair.key}.tiff`,
    })),
    steps: plan,
  };
  let fileHandle;
  if (byId('pair-save-disk').checked && typeof window.showSaveFilePicker === 'function') {
    choosingArchive = true;
    updateButtons();
    try {
      fileHandle = await window.showSaveFilePicker({
        suggestedName: '配对处理结果.zip',
        types: [{ description: 'ZIP 压缩包', accept: { 'application/zip': ['.zip'] } }],
      });
    } catch (error) {
      if (error.name === 'AbortError') return;
      throw error;
    } finally {
      choosingArchive = false;
      updateButtons();
    }
  }
  const start = performance.now();
  startJob('paired', { page, pairs, steps: plan, fileHandle }, data => {
    const seconds = (performance.now() - start) / 1000;
    const sample = data.preview;
    setOutputs([{
      ...sample, stages: data.stages, seconds, zip: data.zip, saved: data.saved, pairCount: data.count,
      archive: data.zip ?? data.archiveFile, archiveHandle: fileHandle, entries: data.entries,
      label: `序号 ${sample.key} · 首对预览`,
      record: { ...record, elapsedSeconds: seconds, previewStatistics: data.stages },
    }]);
    showNotice(data.saved ? `已将 ${data.count} 张结果图写入 ZIP。` : `已生成 ${data.count} 张结果图，可下载全部结果 ZIP。`);
  });
}

function setOutputs(items) {
  outputs = items;
  const resultSelect = byId('result-select');
  resultSelect.replaceChildren(...outputs.map(output => {
    const option = element('option', '', output.label);
    option.value = output.index;
    return option;
  }));
  result = outputs.at(-1);
  resultSelect.value = result.index;
  view = 'result';
  clearCurve();
  renderViewer();
}

byId('run').addEventListener('click', async () => {
  try {
    for (const id of ['select-start', 'select-count', 'number-min', 'number-max']) {
      if (!byId(id).validity.valid) throw new Error('请检查文件筛选范围。');
    }
    const configured = steps.map(step => ({
      ...step, factor: step.operation === 'bin' || step.binning ? step.factor ?? '2' : '1',
    }));
    const page = pageNumber();
    if (pairing()) { await startPairJob(configured, page); return; }
    const groupSelections = new Map(Array.from(groups, ([id, group]) => [id, group.selected]));
    const plan = compileSteps(configured, selected, reference, files, groupSelections);
    const start = performance.now();
    const record = {
      version: 2,
      time: new Date().toISOString(),
      page: page + 1,
      groups: Array.from(groups, ([id, group]) => ({ id, name: group.name })),
      selected: selected.map(index => ({ path: qualifiedPath(index), weight: files[index].weight })),
      reference: reference === null ? null : qualifiedPath(reference),
      steps: plan.map(step => ({
        operation: step.operation,
        input: step.input,
        factor: step.factor,
        binMode: step.binMode,
        keep: step.keep,
        operands: step.operands.map(operand => operand.file === undefined
          ? { step: operand.step + 1, weight: operand.weight }
          : { path: qualifiedPath(operand.file), weight: operand.weight }),
      })),
    };
    startJob('run', { page, steps: plan }, data => {
      const seconds = (performance.now() - start) / 1000;
      const task = { ...record, elapsedSeconds: seconds, statistics: data.stages };
      setOutputs(data.outputs.map(output => ({
        ...output, seconds, record: task, stages: data.stages,
        label: `步骤 ${output.index + 1} · ${operations[plan[output.index].operation]}`,
      })));
    });
  } catch (error) { showNotice(error.message, true); }
});

const palette = [[25, 27, 83], [32, 86, 145], [31, 148, 142], [121, 197, 103], [251, 229, 76]];
function drawImage(canvas, raster, minimum, maximum, mode, limit) {
  const { width, height, channels, values } = raster;
  const scale = Math.min(1, limit / Math.max(width, height));
  const shownWidth = Math.max(1, Math.round(width * scale));
  const shownHeight = Math.max(1, Math.round(height * scale));
  canvas.width = shownWidth;
  canvas.height = shownHeight;
  if (Number.isFinite(limit)) canvas.style.width = `${shownWidth * Math.max(1, 200 / Math.max(shownWidth, shownHeight))}px`;
  const ctx = canvas.getContext('2d');
  const pixels = ctx.createImageData(shownWidth, shownHeight);
  const wide = !Number.isFinite(maximum - minimum);
  const low = wide ? minimum / 2 : minimum;
  const span = wide ? maximum / 2 - low : maximum - low;
  const stretch = value => {
    if (span === 0) return value === minimum ? .5 : Number(value > minimum);
    return Math.min(1, Math.max(0, ((wide ? value / 2 : value) - low) / span));
  };
  const color = mode === 'color' || (mode === 'auto' && channels === 3);
  const channel = ['r', 'g', 'b'].indexOf(mode);
  for (let y = 0; y < shownHeight; y++) {
    const row = Math.floor(y * height / shownHeight) * width;
    for (let x = 0; x < shownWidth; x++) {
      const i = (row + Math.floor(x * width / shownWidth)) * channels;
      const out = (y * shownWidth + x) * 4;
      const valid = channels === 3 && channel >= 0
        ? Number.isFinite(values[i + channel])
        : Number.isFinite(values[i]) && (channels === 1 || (Number.isFinite(values[i + 1]) && Number.isFinite(values[i + 2])));
      if (!valid) continue;
      pixels.data[out + 3] = 255;
      if (color && channels === 3) {
        for (let c = 0; c < 3; c++) pixels.data[out + c] = 255 * stretch(values[i + c]);
      } else {
        const sample = channels === 1 ? values[i] : channel >= 0 ? values[i + channel] : .2126 * values[i] + .7152 * values[i + 1] + .0722 * values[i + 2];
        const stretched = stretch(sample);
        const shown = raster.inverted ? 1 - stretched : stretched;
        if (color) {
          const slot = shown * (palette.length - 1);
          const left = Math.min(palette.length - 2, Math.floor(slot));
          for (let c = 0; c < 3; c++) pixels.data[out + c] = palette[left][c] + (palette[left + 1][c] - palette[left][c]) * (slot - left);
        } else {
          pixels.data[out] = pixels.data[out + 1] = pixels.data[out + 2] = shown * 255;
        }
      }
    }
  }
  ctx.putImageData(pixels, 0, 0);
}

const activeImage = () => view === 'source' ? source : result;

function displayRange(record) {
  let min = optionalNumber('display-min') ?? record.stats.min ?? 0;
  let max = optionalNumber('display-max') ?? record.stats.max ?? 1;
  if (byId('display-min').value === '' && min > max) min = max;
  if (byId('display-max').value === '' && max < min) max = min;
  return { min, max, valid: min <= max };
}

function showPixel() {
  const raster = activeImage()?.raster;
  if (!raster || !coordinate || coordinate.x >= raster.width || coordinate.y >= raster.height) {
    byId('pixel-readout').textContent = '';
    return;
  }
  const offset = (coordinate.y * raster.width + coordinate.x) * raster.channels;
  const values = Array.from(raster.values.subarray(offset, offset + raster.channels), number);
  byId('pixel-readout').textContent = `(${coordinate.x}, ${coordinate.y}) · ${values.join(' / ')}`;
}

function renderViewer() {
  if (view === 'source' && !source) view = 'result';
  if (view === 'result' && !result && source) view = 'source';
  const record = activeImage();
  byId('view-source').setAttribute('aria-pressed', String(view === 'source'));
  byId('view-result').setAttribute('aria-pressed', String(view === 'result'));
  byId('result-picker').hidden = view !== 'result' || outputs.length < 2;
  byId('empty-preview').hidden = !!record;
  byId('preview').hidden = !record;
  byId('statistics').hidden = !record;
  byId('display-error').hidden = true;
  byId('download-preview').disabled = !record;
  byId('result-message').hidden = !record;
  byId('curve-section').hidden = !record || record.pairCount || record.raster.transformed || !coordinate ||
    coordinate.x >= record.raster.width || coordinate.y >= record.raster.height;
  if (!record) {
    byId('preview-info').textContent = '请选择图片';
    byId('pixel-readout').textContent = '';
    updateButtons();
    return;
  }
  const { raster, stats } = record;
  const { min, max, valid } = displayRange(record);
  if (!valid) {
    byId('display-error').textContent = '显示下限不能大于显示上限。';
    byId('display-error').hidden = false;
    byId('download-preview').disabled = true;
  }
  drawImage(byId('preview'), raster, valid ? min : stats.min ?? 0, valid ? max : stats.max ?? 1, byId('display-mode').value, 1500);
  byId('preview-info').textContent = `${record.label} · ${raster.width} × ${raster.height} · ${raster.bits} 位 · ${raster.channels === 1 ? '灰度' : 'RGB'}`;
  byId('stat-min').textContent = number(stats.min);
  byId('stat-max').textContent = number(stats.max);
  byId('stat-mean').textContent = number(stats.mean);
  byId('stat-invalid').textContent = count(stats.invalidPixels);
  const zeros = record.stages?.flatMap((stage, index) => stage.stats.zeroPixels ? [`步骤 ${index + 1} 有 ${count(stage.stats.zeroPixels)} 个除零像素`] : []) ?? [];
  const crop = raster.crop;
  const cropNote = crop ? `裁边（左 / 右 / 上 / 下） ${crop.left} / ${crop.right} / ${crop.top} / ${crop.bottom} 像素` : '';
  const resultNote = record.pairCount
    ? `已处理 ${record.pairCount} 对，用时 ${record.seconds.toFixed(2)} 秒${record.saved ? '，已保存 ZIP' : ''}`
    : `${record.stages?.length} 步完成，用时 ${record.seconds?.toFixed(2)} 秒`;
  byId('result-message').textContent = view === 'result'
    ? [resultNote, cropNote, ...zeros].filter(Boolean).join('。')
    : [raster.format, raster.detail, raster.frames > 1 ? `页 / 帧 ${raster.page + 1} / ${raster.frames}` : null].filter(Boolean).join(' · ');
  showPixel();
  updateButtons();
}

byId('view-source').addEventListener('click', () => { view = 'source'; renderViewer(); });
byId('view-result').addEventListener('click', () => { view = 'result'; renderViewer(); });
byId('result-select').addEventListener('change', event => {
  result = outputs.find(output => output.index === Number(event.target.value));
  clearCurve();
  renderViewer();
});
for (const id of ['display-mode', 'display-min', 'display-max']) byId(id).addEventListener('input', renderViewer);
byId('preview').addEventListener('click', event => {
  const bounds = event.target.getBoundingClientRect(), { width, height } = activeImage().raster;
  coordinate = {
    x: Math.min(width - 1, Math.max(0, Math.floor((event.clientX - bounds.left) / bounds.width * width))),
    y: Math.min(height - 1, Math.max(0, Math.floor((event.clientY - bounds.top) / bounds.height * height))),
  };
  clearCurve();
  showPixel();
  byId('curve-section').hidden = Boolean(activeImage().pairCount || activeImage().raster.transformed);
  updateButtons();
});

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = element('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

byId('reuse-result').addEventListener('click', async () => {
  const output = result;
  if (!output || groups.get(output.inputGroup)?.indices.length || output.addingInputs) return;
  output.addingInputs = true;
  updateButtons();
  try {
    let entries, name;
    if (output.pairCount) {
      name = '配对结果';
      const archive = output.archive ?? await output.archiveHandle.getFile();
      if (archive.size < output.entries.at(-1).end) throw new Error('结果 ZIP 不完整。');
      entries = output.entries.map(({ name: path, start, end }) => ({
        path,
        file: new File([archive.slice(start, end)], path, { type: 'image/tiff' }),
      }));
    } else {
      const { floatTiffParts } = await import('./batch-image-archive.mjs');
      const path = `result_${output.index + 1}.tiff`;
      name = `计算结果 · ${output.label}`;
      entries = [{ path, file: new File(floatTiffParts(output.raster), path, { type: 'image/tiff' }) }];
    }
    const id = appendGroups([{ name, entries, targetGroup: output.inputGroup ?? null }]);
    if (id !== null) {
      output.inputGroup = id;
      showNotice(`已将 ${count(entries.length)} 张结果图加入组${id}。按组计算时可输入「组${id}」。`);
    }
  } catch (error) {
    showNotice(`无法将结果加入文件组：${error.message}`, true);
  } finally {
    output.addingInputs = false;
    updateButtons();
  }
});

byId('download-pair-zip').addEventListener('click', () => download(result.zip, '配对处理结果.zip'));
byId('download-data').addEventListener('click', () => download(numpyBlob(result.raster),
  result.pairCount ? `配对处理-序号${result.key}.npy` : `批量图片处理-步骤${result.index + 1}.npy`));
byId('download-preview').addEventListener('click', () => {
  const record = activeImage();
  const { min, max } = displayRange(record);
  const canvas = element('canvas');
  try {
    drawImage(canvas, record.raster, min, max, byId('display-mode').value, Infinity);
    canvas.toBlob(blob => {
      if (blob) download(blob, `批量图片处理-${record.index !== undefined && record.record ? `步骤${record.index + 1}-` : ''}预览.png`);
      else showNotice('浏览器无法生成此尺寸的预览 PNG。', true);
    }, 'image/png');
  } catch (error) { showNotice(`生成 PNG 失败：${error.message}`, true); }
});
byId('download-task').addEventListener('click', () => {
  const body = JSON.stringify(result.record, null, 2);
  download(new Blob([body], { type: 'application/json' }), '批量图片处理-任务.json');
});

function clearCurve() {
  curveData = null;
  byId('curve').hidden = true;
  byId('download-curve').hidden = true;
  byId('curve-info').textContent = coordinate ? `坐标 (${coordinate.x}, ${coordinate.y}) · 读取所选源图的原始数值` : '';
}

function plotCurve() {
  const canvas = byId('curve');
  const ctx = canvas.getContext('2d');
  const { points, entries } = curveData;
  const numeric = entries.every(entry => entry.suffix !== null);
  const indices = entries.map((entry, index) => numeric ? entry.suffix : index + 1);
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
  for (const [index, point] of points.entries()) {
    xMin = Math.min(xMin, indices[index]);
    xMax = Math.max(xMax, indices[index]);
    for (const value of point) if (Number.isFinite(value)) { yMin = Math.min(yMin, value); yMax = Math.max(yMax, value); }
  }
  canvas.hidden = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.font = '13px sans-serif';
  ctx.fillStyle = '#3c5574';
  if (!Number.isFinite(yMin)) { ctx.fillText('所选坐标没有有效数值。', 24, 32); return; }
  const left = 112, top = 17, right = canvas.width - 36, bottom = canvas.height - 54;
  const scale = (value, from, to) => from === to ? .5 : (value - from) / (to - from);
  for (let i = 0; i <= 4; i++) {
    const x = left + i / 4 * (right - left);
    const y = bottom - i / 4 * (bottom - top);
    ctx.strokeStyle = '#d4e0ef';
    ctx.beginPath();
    ctx.moveTo(left, y); ctx.lineTo(right, y);
    ctx.moveTo(x, top); ctx.lineTo(x, bottom);
    ctx.stroke();
    ctx.textAlign = 'right';
    ctx.fillText(number(yMin + i / 4 * (yMax - yMin)), left - 6, y + 4);
    ctx.textAlign = 'center';
    ctx.fillText(number(xMin + i / 4 * (xMax - xMin)), x, bottom + 19);
  }
  ctx.fillText(numeric ? '文件名末尾数值' : '所选图片序号', (left + right) / 2, bottom + 39);
  const colors = points[0].length === 1 ? ['#2161bf'] : ['#be3555', '#248356', '#2965c7'];
  for (const [channel, color] of colors.entries()) {
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let connected = false;
    const lone = [];
    for (const [index, point] of points.entries()) {
      const value = point[channel];
      if (!Number.isFinite(value)) { connected = false; continue; }
      const x = left + scale(indices[index], xMin, xMax) * (right - left);
      const y = bottom - scale(value, yMin, yMax) * (bottom - top);
      if (connected) ctx.lineTo(x, y);
      else { ctx.moveTo(x, y); lone.push([x, y]); }
      connected = true;
    }
    ctx.stroke();
    for (const [x, y] of lone) { ctx.beginPath(); ctx.arc(x, y, 2.5, 0, 2 * Math.PI); ctx.fill(); }
  }
}

byId('load-curve').addEventListener('click', () => {
  try {
    const page = pageNumber();
    const indices = [...selected];
    const point = { ...coordinate };
    const entries = indices.map(index => files[index]);
    startJob('curve', { page, indices, ...point }, ({ points }) => {
      if (point.x !== coordinate?.x || point.y !== coordinate?.y ||
          indices.length !== selected.length || indices.some((index, i) => index !== selected[i]) || page !== pageNumber()) return;
      curveData = { points, entries };
      byId('curve-info').textContent = `坐标 (${point.x}, ${point.y}) · ${count(points.length)} 张源图`;
      byId('download-curve').hidden = false;
      plotCurve();
    });
  } catch (error) { showNotice(error.message, true); }
});

byId('download-curve').addEventListener('click', () => {
  const { points, entries } = curveData;
  const columns = points[0].length === 1 ? 'value' : 'R,G,B';
  const rows = points.map((point, index) => {
    const entry = entries[index];
    const values = point.map(channel => Number.isFinite(channel) ? channel : '').join(',');
    const path = /^\s*[=+@-]/.test(entry.path) ? "'" + entry.path : entry.path;
    return `"${path.replaceAll('"', '""')}",${entry.suffix ?? ''},${values}`;
  });
  download(new Blob(['\uFEFF', `file,sequence,${columns}\r\n`, rows.join('\r\n')], { type: 'text/csv;charset=utf-8' }), '像素序列.csv');
});

changeCalculationMode();
renderFiles();
