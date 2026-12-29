const $=id=>document.getElementById(id);
const status=msg=>{$('status').textContent=msg;};
let lastUpdaterCheckId=null;
let manualUpdateTimer=null;
let manualUpdateBaseline=null;
let manualUpdateTries=0;
function needsActivation(info) {
  return !!(info?.active_revision && info?.installed_revision &&
    info.active_revision!==info.installed_revision);
}
function updaterSummary(info,version=null) {
  // IMPORTANT: a successful disk check is not proof Chrome loaded that code.
  if(needsActivation(version)) return 'Файлы обновлены, но Chrome ещё исполняет предыдущую версию. Ожидается активация.';
  if(version?.runtime_integrity==='mismatch') return 'Исполняемый код не совпадает с файлами; ожидается безопасная перезагрузка.';
  const state=info?.state||'unknown';
  if(state==='current') return 'Обновлений нет — активна актуальная версия.';
  if(state==='updated') return 'Новая версия установлена. Chrome должен её активировать.';
  if(state==='checking') return 'Выполняется проверка обновлений GitHub…';
  if(state==='error') return 'Ошибка проверки: '+(info.error_code||'неизвестная ошибка');
  return 'Ожидание первой проверки обновлений.';
}
function stopUpdateWatch() {
  if(manualUpdateTimer!==null) clearInterval(manualUpdateTimer);
  manualUpdateTimer=null;
}
async function watchManualUpdate() {
  manualUpdateTries++;
  try {
    const result=await chrome.runtime.sendMessage({type:'GET_UPDATE_STATUS'});
    if(result?.error) throw new Error(result.error);
    if(result?.check_id && result.check_id!==manualUpdateBaseline && result.trigger==='manual') {
      const version=await chrome.runtime.sendMessage({type:'GET_VERSION'});
      const note=updaterSummary(result,version);
      status(note);
      if(['current','updated','error'].includes(result.state)) {
        // The popup's final verdict must also reflect *loaded* worker revision.
        // New code may require a separate Chrome reload after ZIP installation.
        stopUpdateWatch();
        await showVersion();
        return;
      }
    }
  } catch(err) {
    stopUpdateWatch();
    status('Не удалось прочитать результат обновления: '+err.message);
    return;
  }
  if(manualUpdateTries>=55) {
    stopUpdateWatch();
    status('Нет подтверждения запуска обновлятора. Проверьте запрос Chrome на открытие приложения Windows.');
  }
}
function isValidBase(raw) {
  const u=new URL(raw);
  if(u.username||u.password||u.search||u.hash) throw new Error('URL без параметров и паролей');
  if(u.protocol!=='https:' && !(u.protocol==='http:' && ['127.0.0.1','localhost'].includes(u.hostname))) {
    throw new Error('Укажите HTTPS-адрес');
  }
  return u;
}
async function showTabGroupPermission() {
  const button=$('enableTabGroups'),label=$('tabGroupPermission');
  if(typeof chrome.permissions?.contains!=='function') {
    label.textContent='этот Chrome не поддерживает проверку разрешения';
    button.hidden=true;
    return;
  }
  const granted=await chrome.permissions.contains({permissions:['tabGroups']});
  label.textContent=granted?'включено':'не включено';
  button.hidden=granted||typeof chrome.permissions?.request!=='function';
}
async function showVersion() {
  const info=await chrome.runtime.sendMessage({type:'GET_VERSION'});
  if(!info || info.error) throw new Error(info?.error || 'Версия недоступна');
  $('deviceName').textContent=info.device_name || 'не зарегистрирован';
  $('deviceCapacity').textContent=Number.isInteger(info.book_slots) ? ' · '+info.book_slots+' слотов РКБ' : '';
  $('activeRevision').textContent=info.active_revision || 'не подтверждена';
  $('installedRevision').textContent=info.installed_revision || 'не определена';
  $('manifestVersion').textContent=info.manifest_version || '—';
  $('integrity').textContent=needsActivation(info) ? 'ожидается активация новой версии' :
    info.runtime_integrity==='ok' ? 'проверена' :
    info.runtime_integrity==='mismatch' ? 'несовпадение файлов (ожидается перезагрузка)' : 'не проверена';
  const updater=info.updater||{};
  lastUpdaterCheckId=updater.check_id||null;
  $('updateStatus').textContent=(updater.trigger==='manual' ? 'Ручная проверка. ' : updater.trigger==='scheduled' ? 'Автоматическая проверка. ' : '')+updaterSummary(updater,info)+
    (updater.checked_at ? ' Проверено: '+updater.checked_at : '');
  $('heartbeatStatus').textContent=info.last_connection_error ?
    'Ошибка: '+info.last_connection_error : (info.last_heartbeat_at || 'нет подтверждения');
  try {await showTabGroupPermission();} catch(err) {
    $('tabGroupPermission').textContent='проверка недоступна';
    $('enableTabGroups').hidden=true;
  }
}
async function showScheduledTasks() {
  const list=$('scheduledTasks');
  try {
    const result=await chrome.runtime.sendMessage({type:'GET_SCHEDULED_TASKS'});
    const tasks=Array.isArray(result?.tasks)?result.tasks:[];
    list.replaceChildren();
    if(!tasks.length) {
      const empty=document.createElement('div');
      empty.className='small';
      empty.textContent='Нет ближайших запусков';
      list.append(empty);
      return;
    }
    for(const task of tasks) {
      const row=document.createElement('div');
      row.className='scheduled-item';
      const when=document.createElement('time');
      when.className='scheduled-time';
      const date=new Date(task.scheduled_at);
      when.textContent=Number.isFinite(date.getTime()) ?
        date.toLocaleString('ru-RU',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}) : '—';
      const label=document.createElement('span');
      label.className='scheduled-label';
      label.textContent=typeof task.label==='string'&&task.label.trim()?task.label:'Задача';
      row.append(when,label);
      list.append(row);
    }
  } catch {
    list.textContent='Расписание пока недоступно';
  }
}
async function init() {
  const {config,lastResult,lastError,pendingReport}=await chrome.storage.local.get(['config','lastResult','lastError','pendingReport']);
  if(config) {
    $('url').value=config.url||'';$('device').value=config.deviceId||'desktop';
    $('token').value=config.token||'';$('enabled').checked=!!config.enabled;
  }
  if(pendingReport) status('Команда ожидает подтверждения: '+pendingReport.job_id+' ('+pendingReport.status+')');
  else if(lastResult) status(`${lastResult.status}: ${lastResult.message||''}\n${lastResult.chat_url||''}`);
  else if(lastError) status('Ошибка связи: '+lastError.message);
  try {await showVersion();} catch(err) {status('Ошибка сведений о версии: '+err.message);}
  await showScheduledTasks();
}
$('enableTabGroups').addEventListener('click',async()=>{
  const button=$('enableTabGroups');
  button.disabled=true;
  try {
    if(typeof chrome.permissions?.request!=='function')
      throw new Error('Этот Chrome не поддерживает запрос дополнительного разрешения');
    // Optional permission is requested only from this explicit user gesture.
    const granted=await chrome.permissions.request({permissions:['tabGroups']});
    if(!granted) status('Разрешение не предоставлено. Launcher продолжит открывать вкладки без групп.');
    else status('Группы вкладок включены. Новые и повторно открываемые вкладки будут распределяться по целям.');
    await showTabGroupPermission();
  } catch(err) {
    status('Не удалось включить группы вкладок: '+err.message);
  } finally {button.disabled=false;}
});
$('save').addEventListener('click',async()=>{
  $('save').disabled=true;
  try {
    const u=isValidBase($('url').value.trim());
    // Chrome permission match patterns must not include port numbers.
    // The configured fetch URL below retains its exact port (e.g. :8177).
    const origin=u.protocol+'//'+u.hostname+'/*';
    // Must be called directly from user gesture to request Chrome permission.
    const granted=await chrome.permissions.request({origins:[origin]});
    if(!granted) throw new Error('Разрешение Chrome на доступ к серверу не получено');
    const config={url:u.origin+u.pathname.replace(/\/+$/,''),deviceId:$('device').value.trim(),
      token:$('token').value.trim(),enabled:$('enabled').checked};
    const result=await chrome.runtime.sendMessage({type:'CONFIGURE',config});
    if(result.error) throw new Error(result.error);
    status(config.enabled ? 'Настройки сохранены. Приём команд включён.' : 'Настройки сохранены. Приём команд выключен; отчёты о версии включены.');
    await showVersion();
  } catch(err) {status('Ошибка: '+err.message);}
  finally {$('save').disabled=false;}
});
$('poll').addEventListener('click',async()=>{
  $('poll').disabled=true;status('Проверяю очередь…');
  try {
    const result=await chrome.runtime.sendMessage({type:'POLL_NOW'});
    if(result.error) throw new Error(result.error);
    status(result.commands_disabled ? 'Сервер получил версию. Приём команд выключен.' :
      result.commands_blocked ? 'Сервер получил версию, но отправка заблокирована до проверки обновления.' :
      result.idle ? 'Связь установлена, очередь пуста.' : JSON.stringify(result,null,2));
    await showVersion();
    await showScheduledTasks();
  } catch(err) {status('Ошибка: '+err.message);}
  finally {$('poll').disabled=false;}
});
$('updateNow').addEventListener('click',()=>{
  // Native click to a registered OS protocol; leave default navigation intact.
  // The OS may request the user's approval to launch the registered app.
  stopUpdateWatch();
  manualUpdateBaseline=lastUpdaterCheckId;
  manualUpdateTries=0;
  status('Запрашиваю проверку обновлений. Если Chrome спросит разрешение открыть приложение Windows, подтвердите.');
  // Only poll one tiny local JSON status file while THIS popup stays open.
  // Reopening the popup later also shows the latest terminal result.
  manualUpdateTimer=setInterval(()=>watchManualUpdate(),1200);
});
$('refresh').addEventListener('click',async()=>{
  try {await showVersion();await showScheduledTasks();} catch(err) {status('Ошибка: '+err.message);}
});
$('exportLog').addEventListener('click',async()=>{
  const button=$('exportLog');
  button.disabled=true;
  try {
    const result=await chrome.runtime.sendMessage({type:'GET_TELEMETRY_EXPORT'});
    if(!result||result.error)throw new Error(result?.error||'Журнал недоступен');
    const metadata={...result};
    delete metadata.events;
    const lines=[JSON.stringify({record_type:'launcher_log_export',...metadata}),
      ...(result.events||[]).map(event=>JSON.stringify(event))];
    const blob=new Blob([lines.join('\n')+'\n'],{type:'application/x-ndjson;charset=utf-8'});
    const href=URL.createObjectURL(blob);
    const link=document.createElement('a');
    link.href=href;
    const device=String(result.device_id||'chrome').replace(/[^a-z0-9_-]+/gi,'-');
    link.download='chatgpt-launcher-'+device+'-'+new Date().toISOString().replace(/[:.]/g,'-')+'.jsonl';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(()=>URL.revokeObjectURL(href),1000);
    $('logInfo').textContent=`Событий: ${result.event_count}; пропущено из-за лимита: ${result.dropped_events}; ожидает отправки: ${result.pending_uploads}`;
    status('Журнал выгружен в JSONL. В файл вошли все события, сохранённые в локальном профиле Chrome.');
  } catch(err) {
    status('Не удалось выгрузить журнал: '+err.message);
  } finally {button.disabled=false;}
});
init();
