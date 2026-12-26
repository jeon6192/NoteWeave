// Apple 메모를 읽기만 해. 메모마다 JSON·본문·첨부를 0700 임시 폴더에 쓰고, 진행은 표준 출력에 한 줄씩 적어.
// 사용자 글자와 설정은 이 원문에 끼워 넣지 않고 config.json으로만 받아.
ObjC.import('Foundation');
// 권한 거부, 메모 앱 종료, 연결 끊김, 디스크 부족이야. 남은 메모도 모두 실패하니 바로 멈춰.
const FATAL = [-1743, -600, -609, -34];
const TIMEOUT = -1712, MAX_TIMEOUTS = 3;

function exportNotes(app, root) {
  const files = $.NSFileManager.defaultManager;
  const config = JSON.parse($.NSString.stringWithContentsOfFileEncodingError(root + '/config.json', 4, null).js);
  const known = new Map(config.known), trashNames = new Set(config.trashNames), defaultNames = new Set(config.defaultNames);
  // 짝 없는 서로게이트가 섞인 JSON은 앱이 읽지 못해.
  const well = (text) => text.replace(/\p{Surrogate}/gu, '\ufffd');
  const encode = (row) => JSON.stringify(row, (key, value) => typeof value === 'string' ? well(value) : value);
  const plain = (name) => String(name).normalize('NFC').replace(/[\s\u00a0\u00ad]+/g, ' ').trim();
  const out = (row) => $.NSFileHandle.fileHandleWithStandardOutput.writeData($(encode(row) + '\n').dataUsingEncoding(4));
  // 응답이 없으면 요청마다 몇 분씩 기다려서, 이어서 세 번이면 멈춰.
  let timeouts = 0;
  const fatal = (e) => FATAL.includes(e.errorNumber) || e.errorNumber === TIMEOUT && ++timeouts >= MAX_TIMEOUTS;
  const checkSpace = () => {
    const info = files.attributesOfFileSystemForPathError(root, null);
    if (!info.isNil() && Number(info.objectForKey('NSFileSystemFreeSize').js) < config.minFreeBytes) throw Object.assign(new Error('nw-disk-full'), { errorNumber: -34 });
  };
  const write = (path, text) => {
    if (!$(text).dataUsingEncodingAllowLossyConversion(4, true).writeToFileAtomically(path, true)) {
      checkSpace();
      throw Object.assign(new Error('임시 파일을 쓰지 못했어요'), { errorNumber: -600 });
    }
  };
  const attempt = (read) => {
    try { return read(); } catch (e) { if (fatal(e)) throw e; return null; }
  };
  const time = (read) => { const date = attempt(read); return date ? date.getTime() : null; };

  const folders = new Map(), plan = new Map(), trashed = new Set(), trashFolders = new Set(), used = new Set();
  app.accounts().forEach((account, owner) => {
    const accountName = plain(account.name()), defaultId = attempt(() => account.defaultFolder.id());
    const visit = (folder, parent, inTrash) => {
      const id = folder.id();
      if (folders.has(id)) return;
      const name = plain(folder.name()), top = parent.length === 0;
      const trash = inTrash || (top && trashNames.has(name) ? name : null);
      const main = top && (defaultId === null ? defaultNames.has(name) : id === defaultId);
      const path = main ? parent : parent.concat([name]);
      folders.set(id, { path, trash, owner, accountName });
      const ids = folder.notes.id();
      if (trash) {
        ids.forEach((note) => trashed.add(note));
        if (ids.length) trashFolders.add(trash);
      } else {
        const dates = attempt(() => folder.notes.modificationDate()) || [];
        ids.forEach((note, i) => {
          if (!plan.has(note)) plan.set(note, { folder: id, modified: dates.length === ids.length && dates[i] ? dates[i].getTime() : null });
        });
      }
      for (const child of folder.folders()) visit(child, path, trash);
    };
    // 계정의 폴더 목록에는 하위 폴더도 섞여 나와. 맨 위 폴더부터 내려가야 경로가 맞아.
    const all = account.folders(), nested = new Set();
    for (const folder of all) for (const child of folder.folders()) nested.add(child.id());
    for (const folder of all) if (!nested.has(folder.id())) visit(folder, [], null);
  });
  for (const id of trashed) plan.delete(id);
  for (const item of plan.values()) used.add(folders.get(item.folder).owner);

  const total = plan.size;
  let done = 0, fresh = 0, over = 0, overKnown = 0;
  out({ done, total, trash: { count: trashed.size, folders: [...trashFolders] } });
  // 앱이 아직 가져가지 않은 메모야. 앱은 다 쓴 메모의 파일을 지워.
  let waiting = [];
  const makeRoom = () => {
    for (;;) {
      if (waiting.length < config.maxWaiting) return;
      waiting = waiting.filter((n) => files.fileExistsAtPath(root + '/note-' + n + '.json'));
      if (waiting.length < config.maxWaiting) return;
      // 앱이 꺼졌으면 읽을 쪽이 없는 출력에 쓰는 순간 끝나.
      out({ done: done - 1, total });
      delay(0.1);
    }
  };
  // 전부 다시 가져올 때 상한에 걸리면 이어지지 않으니, 아직 없는 메모부터 가져와.
  const order = config.scope === 'all' ? [...plan].sort((a, b) => known.has(a[0]) - known.has(b[0])) : plan;
  for (const [id, item] of order) {
    done++;
    const note = app.notes.byId(id), before = known.get(id), slow = timeouts;
    // 이 메모에서 시간 초과가 없었으면 이어진 것이 아니야.
    const answered = () => { if (timeouts === slow) timeouts = 0; };
    if (before !== undefined && config.scope !== 'all') {
      const differs = (at) => at !== null && Math.abs(at - before) >= 1000;
      const suspect = item.modified === null || differs(item.modified);
      const changed = suspect && differs(time(() => note.modificationDate()));
      if (suspect) answered();
      if (!changed || config.scope === 'new') { out({ done, total, skipped: true, changed }); continue; }
    }
    if (fresh >= config.maxNotes) { over++; if (before !== undefined) overKnown++; out({ done, total }); continue; }
    makeRoom();
    let title = '';
    const body = root + '/body-' + done + '.html', directory = root + '/files-' + done;
    try {
      title = plain(note.name() || '');
      // 스마트 폴더로 먼저 만난 메모도 실제로 들어 있는 폴더를 따라.
      const place = folders.get(attempt(() => note.container.id())) || folders.get(item.folder);
      if (place.trash) { answered(); out({ done, total, trashed: true }); continue; }
      if (note.passwordProtected()) { answered(); out({ done, total, locked: title }); continue; }
      fresh++;
      const row = {
        id, title, folder: used.size > 1 ? [place.accountName].concat(place.path) : place.path,
        created: time(() => note.creationDate()), modified: time(() => note.modificationDate()),
        files: [], links: [], lost: [],
      };
      const html = note.body();
      write(body, well(html));
      let unnamed = 0, count = 0;
      for (const attachment of note.attachments()) {
        const name = plain(attempt(() => attachment.name()) || ''), url = attempt(() => attachment.url());
        if (url) { row.links.push({ name: name || url, url }); continue; }
        const number = ++count, target = directory + '/' + number + '.bin';
        try {
          files.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(directory, true, $(), null);
          app.save(attachment, { in: Path(target) });
          const info = files.attributesOfItemAtPathError(target, null);
          if (info.isNil()) throw new Error('저장된 파일이 없어요');
          // 페이지 문서처럼 폴더로 나오는 첨부는 안의 파일까지 더해.
          const bytes = (path) => Number(files.attributesOfItemAtPathError(path, null).objectForKey('NSFileSize').js);
          const inside = files.subpathsAtPath(target);
          if ((inside.isNil() ? [] : inside.js).reduce((sum, path) => sum + bytes(target + '/' + path.js), bytes(target)) > config.maxAttachmentBytes) {
            files.removeItemAtPathError(target, null);
            row.lost.push({ name: name || '이름 없는 첨부', tooLarge: true });
            continue;
          }
          row.files.push({ number, name, cid: attempt(() => attachment.contentIdentifier()) });
        } catch (e) {
          if (fatal(e)) throw e;
          checkSpace();
          if (name) row.lost.push({ name, tooLarge: false }); else unnamed++;
        }
      }
      // 표도 첨부로 세는데 파일로는 나오지 않아. 본문에 들어 있으니 잃은 것으로 적지 않아.
      for (let left = unnamed - (html.match(/<table/gi) || []).length; left > 0; left--) row.lost.push({ name: '이름 없는 첨부', tooLarge: false });
      write(root + '/note-' + done + '.json', encode(row));
      waiting.push(done);
      answered();
      out({ done, total, ready: done });
    } catch (e) {
      files.removeItemAtPathError(body, null);
      files.removeItemAtPathError(directory, null);
      if (fatal(e)) throw e;
      out({ done, total, failed: { title, reason: String(e) } });
    }
  }
  out({ done, total, end: { over, overKnown } });
}

function run(argv) { exportNotes(Application('Notes'), argv[0]); }
