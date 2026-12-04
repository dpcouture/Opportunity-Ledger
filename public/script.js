const STATUSES = [
    {key:'planned', label:'Planned', color:'lightblue'}, // Application is planned but not yet submitted
    {key:'applied', label:'Applied', color:'sky'}, // Application has been submitted
    {key:'assesed', label:'Assessed', color:'blue'}, // Online assessment received and in progress
    {key:'interview', label:'Intvw', color:'amber'}, // Interview stage reached
    {key:'offer', label:'Offer', color:'green'}, // Job offer received
    {key:'rejected', label:'Rej', color:'rust'}, // Application rejected
    {key:'withdrawn', label:'Withdrew', color:'gray'}, // Application withdrawn by the applicant
];
  const STATUS_MAP = Object.fromEntries(STATUSES.map(s=>[s.key,s]));
  let STORAGE_KEY = 'internship-entries'; // becomes 'internship-entries:<username>' after login check

  // fetch wrapper: if the session expired, send the user back to the login page
  async function apiFetch(url, opts){
    const res = await fetch(url, opts);
    if(res.status === 401){ location.href = '/login.html'; throw new Error('Not logged in'); }
    return res;
  }
  
  let entries = [];
  let activeFilter = 'all';
  let expandedId = null;
  let draggedElement = null;
  
  function uid(){ return 'e' + Date.now() + Math.random().toString(36).slice(2,7); }
  function todayStr(){ return new Date().toISOString().slice(0,10); }
  
  async function loadEntries(){
    try {
      const res = await apiFetch('/api/entries');
      if(res.ok) {
        entries = await res.json();
      } else {
        throw new Error('Server unreachable');
      }
    } catch(e) {
      const local = localStorage.getItem(STORAGE_KEY);
      entries = local ? JSON.parse(local) : [];
    }
    render();
  }
  
  async function saveEntries(){
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
    try {
      await apiFetch('/api/entries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(entries)
      });
    } catch(e) {
      console.warn('Backend server not connected. Saved to local storage.');
    }
  }
  
  function daysBetween(a,b){
    return Math.round((new Date(b) - new Date(a)) / 86400000);
  }
  
  function parseQuickCompany(raw){
    let m = raw.split(/\s+-\s+|\s+@\s+|\s+at\s+/i);
    if(m.length >= 2){
      return { company: m[0].trim(), role: m.slice(1).join(' ').trim() };
    }
    return { company: raw.trim(), role: '' };
  }
  
  async function addEntry(status){
    status = status || 'applied';
    const rawCompany = document.getElementById('qCompany').value.trim();
    const rawRole = document.getElementById('qRole').value.trim();
    if(!rawCompany) return;
  
    let company = rawCompany, role = rawRole;
    if(!role){
      const parsed = parseQuickCompany(rawCompany);
      company = parsed.company;
      role = parsed.role;
    }
  
    const entry = {
      id: uid(),
      company, role,
      status,
      dateApplied: status === 'applied' ? todayStr() : '',
      targetApplyDate: '',
      deadline: '',
      roleDescription: '',
      location: '',
      workMode: '',
      salary: '',
      link: '',
      poc: '',
      pocDetails: '',
      lastContact: '',
      plannedContact : '',
      source: '',
      notes: '',
      files: []
    };
    entries.unshift(entry);
    await saveEntries();
    document.getElementById('qCompany').value = '';
    document.getElementById('qRole').value = '';
    document.getElementById('qCompany').focus();
    render();
  }
  
  async function updateEntry(id, field, value){
    const e = entries.find(x=>x.id===id);
    if(!e) return;
    e[field] = value;
    if(field === 'status' && value === 'applied' && !e.dateApplied){
      e.dateApplied = todayStr();
    }
    await saveEntries();
    const tag = document.querySelector(`.savedTag[data-id="${id}"]`);
    if(tag){
      tag.classList.add('show');
      setTimeout(()=>tag.classList.remove('show'), 900);
    }
    renderStatsAndTabs();
    if(field === 'status'){
      const wasExpanded = expandedId;
      render();
      expandedId = wasExpanded;
      render();
    }
  }
  
  async function deleteEntry(id){
    entries = entries.filter(x=>x.id!==id);
    if(expandedId === id) expandedId = null;
    await saveEntries();
    render();
  }
  
  function renderStatsAndTabs(){
    const statsBar = document.getElementById('statsBar');
    const total = entries.length;
    const active = entries.filter(e=>!['rejected','withdrawn', 'planned'].includes(e.status)).length;
    const talking = entries.filter(e=>['assesed','interview','offer'].includes(e.status)).length;
    // Print talking count
    console.log(`Talking: ${talking}`);
    statsBar.innerHTML = `
      <div><b>${total}</b>total</div>
      <div><b>${active}</b>active</div>
      <div><b>${talking}</b>talking</div>
    `;
  
    const tabs = document.getElementById('tabs');
    const counts = {all: entries.length};
    STATUSES.forEach(s => counts[s.key] = entries.filter(e=>e.status===s.key).length);
    const tabDefs = [{key:'all', label:'All'}, ...STATUSES];
    tabs.innerHTML = tabDefs.map(t => `
      <div class="tab ${activeFilter===t.key?'active':''} ${counts[t.key]===0?'empty':''}" data-filter="${t.key}">
        ${t.label} <span class="n">${counts[t.key]}</span>
      </div>
    `).join('');
    tabs.querySelectorAll('.tab').forEach(el=>{
      el.addEventListener('click', ()=>{
        activeFilter = el.dataset.filter;
        render();
      });
    });
  }
  
  function render(){
    renderStatsAndTabs();
  
    const dl = document.getElementById('companyList');
    const uniqueCompanies = [...new Set(entries.map(e=>e.company))];
    dl.innerHTML = uniqueCompanies.map(c=>`<option value="${escapeHtml(c)}">`).join('');
  
    const ledger = document.getElementById('ledger');
    let list = activeFilter === 'all' ? entries : entries.filter(e=>e.status===activeFilter);
  
    if(list.length === 0){
      ledger.innerHTML = `<div class="empty"><div class="big">Nothing here yet</div>Log your first application above — company name is all it takes.</div>`;
      return;
    }
  
    ledger.innerHTML = list.map(e => rowTemplate(e)).join('');
  
    // Setup drag and drop
    ledger.querySelectorAll('.row').forEach(row => {
      row.draggable = true;
      row.addEventListener('dragstart', handleDragStart);
      row.addEventListener('dragover', handleDragOver);
      row.addEventListener('drop', handleDrop);
      row.addEventListener('dragend', handleDragEnd);
      row.addEventListener('dragenter', handleDragEnter);
      row.addEventListener('dragleave', handleDragLeave);
    });
  
    ledger.querySelectorAll('.row-head').forEach(el=>{
      el.addEventListener('click', ()=>{
        const id = el.closest('.row').dataset.id;
        expandedId = expandedId === id ? null : id;
        render();
      });
    });
  
    ledger.querySelectorAll('[data-field]').forEach(el=>{
      const evt = (el.tagName === 'SELECT') ? 'change' : 'blur';
      el.addEventListener(evt, ()=>{
        updateEntry(el.closest('.row').dataset.id, el.dataset.field, el.value);
      });
    });
  
    ledger.querySelectorAll('.stamp-choice').forEach(el=>{
      el.addEventListener('click', (ev)=>{
        ev.stopPropagation();
        updateEntry(el.closest('.row').dataset.id, 'status', el.dataset.status);
      });
    });
  
    ledger.querySelectorAll('.deleteBtn').forEach(el=>{
      el.addEventListener('click', (ev)=>{
        ev.stopPropagation();
        if(confirm('Remove this entry?')) deleteEntry(el.closest('.row').dataset.id);
      });
    });

    // File upload buttons/inputs
    ledger.querySelectorAll('.file-upload-btn').forEach(btn=>{
      btn.addEventListener('click', (ev)=>{
        ev.stopPropagation();
        const id = btn.dataset.id;
        const input = document.querySelector(`.file-upload-input[data-id="${id}"]`);
        if(input) input.click();
      });
    });

    ledger.querySelectorAll('.file-upload-input').forEach(input=>{
      input.addEventListener('change', async (ev)=>{
        ev.stopPropagation();
        const file = input.files[0];
        if(!file) return;
        const id = input.dataset.id;
        await uploadEntryFile(id, file);
        input.value = '';
      });
    });

    ledger.querySelectorAll('.file-remove').forEach(btn=>{
      btn.addEventListener('click', (ev)=>{
        ev.stopPropagation();
        const id = btn.closest('.row').dataset.id;
        const filename = btn.dataset.filename;
        // Display the confirmation box
        const userConfirmed = confirm("Are you sure you want to delete this item?");

        // Handle the user's choice
        if (userConfirmed) {
            removeFileReference(id, filename);
        }
      });
    });
  }
  
  function handleDragStart(e) {
    draggedElement = this;
    this.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/html', this.innerHTML);
  }
  
  function handleDragOver(e) {
    if (e.preventDefault) {
      e.preventDefault();
    }
    e.dataTransfer.dropEffect = 'move';
    return false;
  }
  
  function handleDragEnter(e) {
    if (this !== draggedElement) {
      this.classList.add('drag-over');
    }
  }
  
  function handleDragLeave(e) {
    this.classList.remove('drag-over');
  }
  
  function handleDrop(e) {
    if (e.stopPropagation) {
      e.stopPropagation();
    }
    
    if (draggedElement !== this) {
      const draggedId = draggedElement.dataset.id;
      const targetId = this.dataset.id;
      
      const draggedIndex = entries.findIndex(e => e.id === draggedId);
      const targetIndex = entries.findIndex(e => e.id === targetId);
      
      if (draggedIndex !== -1 && targetIndex !== -1) {
        // Swap entries
        [entries[draggedIndex], entries[targetIndex]] = [entries[targetIndex], entries[draggedIndex]];
        saveEntries();
        render();
      }
    }
    
    return false;
  }
  
  function handleDragEnd(e) {
    this.classList.remove('dragging');
    document.querySelectorAll('.row').forEach(row => {
      row.classList.remove('drag-over');
    });
  }
  
  function escapeHtml(s){
    return (s||'').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }
  
  function rowTemplate(e){
    const st = STATUS_MAP[e.status] || STATUSES[0];
    const isExpanded = expandedId === e.id;
    const daysAgo = e.dateApplied ? daysBetween(e.dateApplied, todayStr()) : null;
    let deadlineFlag = '';
    if(e.deadline){
      const d = daysBetween(todayStr(), e.deadline);
      if(d >= 0 && d <= 7) deadlineFlag = `<span class="deadline-flag">due ${d===0?'today':d+'d'}</span>`;
    }
    let targetFlag = '';
    if(e.status === 'planned' && e.deadline){
      const d = daysBetween(todayStr(), e.deadline);
      targetFlag = `<span class="deadline-flag" style="color:var(--sky);background:var(--sky-bg)">apply ${d===0?'today':d>0?'in '+d+'d':d+'d ago'}</span>`;
    }
    let metaText = '';
    if(e.status === 'planned') metaText = 'not yet applied';
    else if(daysAgo !== null) metaText = daysAgo + 'd ago';
    let lastContactFlag = '';
    if(e.lastContact){
      const d = daysBetween(e.lastContact, todayStr());
      lastContactFlag = `<span class="meta-mini">contact ${d}d ago</span>`;
    }

  
    return `
    <div class="row ${isExpanded?'expanded':''}" data-id="${e.id}">
      <div class="row-head">
        <span class="drag-handle">⋮⋮</span>
        <span class="stamp" style="color:var(--${st.color});border-color:var(--${st.color});background:var(--${st.color}-bg)">${st.label}</span>
        <span class="company">${escapeHtml(e.company)||'—'}</span>
        <span class="role">${escapeHtml(e.role)||'—'}</span>
        ${targetFlag}
        ${deadlineFlag}
        ${lastContactFlag}
        <span class="meta-mini">${metaText}</span>
        <span class="chevron">▸</span>
      </div>
      <div class="row-body">
        <div class="stamp-row">
          ${STATUSES.map(s=>`<button class="stamp-choice" data-status="${s.key}" style="${s.key===e.status?`background:var(--${s.color});color:var(--paper);border-color:var(--${s.color})`:''}"
          >${s.label}</button>`).join('')}
          <span class="savedTag" data-id="${e.id}">saved ✓</span>
        </div>
        <div class="field-grid">
          <div class="field"><label>Company</label><input data-field="company" value="${escapeHtml(e.company)}"></div>
          <div class="field"><label>Role</label><input data-field="role" value="${escapeHtml(e.role)}"></div>
          <div class="field"><label>Target apply date</label><input type="date" data-field="targetApplyDate" value="${e.targetApplyDate||''}"></div>
          <div class="field"><label>Date applied</label><input type="date" data-field="dateApplied" value="${e.dateApplied}"></div>
          <div class="field"><label>Application deadline</label><input type="date" data-field="deadline" value="${e.deadline}"></div>
          <div class="field"><label>Last contact</label><input type="date" data-field="lastContact" value="${e.lastContact||''}"></div>
          <div class="field"><label>Expected contact</label><input type="date" data-field="plannedContact" value="${e.plannedContact||''}"></div>
          <div class="field"><label>Location</label><input data-field="location" value="${escapeHtml(e.location)}" placeholder="City, State"></div>
          <div class="field"><label>Work mode</label>
            <select data-field="workMode">
              <option value="" ${!e.workMode?'selected':''}>—</option>
              <option value="remote" ${e.workMode==='remote'?'selected':''}>Remote</option>
              <option value="hybrid" ${e.workMode==='hybrid'?'selected':''}>Hybrid</option>
              <option value="onsite" ${e.workMode==='onsite'?'selected':''}>On-site</option>
            </select>
          </div>
          <div class="field"><label>Pay / stipend</label><input data-field="salary" value="${escapeHtml(e.salary)}" placeholder="$/hr or /mo"></div>
          <div class="field"><label>Source</label><input data-field="source" value="${escapeHtml(e.source)}" placeholder="Referral, LinkedIn..."></div>
          <div class="field"><label>POC name</label><input data-field="poc" value="${escapeHtml(e.poc||'')}" placeholder="Recruiter / referral name"></div>
          <div class="field"><label>POC details</label><input data-field="pocDetails" value="${escapeHtml(e.pocDetails||'')}" placeholder="Email, phone, LinkedIn"></div>
          <div class="field wide"><label>Link</label><input data-field="link" value="${escapeHtml(e.link)}" placeholder="https://..."></div>
          <div class="field wide"><label>Role description</label><textarea data-field="roleDescription" placeholder="Paste the job description / responsibilities here...">${escapeHtml(e.roleDescription||'')}</textarea></div>
          <div class="field wide"><label>Notes</label><textarea data-field="notes" placeholder="Interview rounds, prep notes, impressions...">${escapeHtml(e.notes)}</textarea></div>

          <div class="field wide files-block">
            <label>Files</label>
            <div class="file-list">
              ${(e.files||[]).map(f=>`<div class="file-item"><a href="/data/${encodeURIComponent(f)}" target="_blank">${escapeHtml(f)}</a> <button class="file-remove" data-filename="${escapeHtml(f)}">Remove</button></div>`).join('')}
            </div>
            <div class="file-upload-row">
              <input type="file" class="file-upload-input" data-id="${e.id}" style="display:none">
              <button class="file-upload-btn" data-id="${e.id}">Upload file</button>
            </div>
          </div>

        </div>
        <div class="row-actions">
          <button class="deleteBtn">Delete entry</button>
        </div>
      </div>
    </div>`;
  }
  
  async function uploadEntryFile(id, file){
    const fd = new FormData();
    fd.append('file', file);
    try{
      const res = await apiFetch('/api/upload', { method: 'POST', body: fd });
      if(!res.ok) throw new Error('Upload failed');
      const data = await res.json();
      if(data && data.success && data.filename){
        const e = entries.find(x=>x.id===id);
        if(!e) return;
        e.files = e.files || [];
        e.files.push(data.filename);
        await saveEntries();
        render();
      } else {
        alert('Upload failed');
      }
    }catch(err){
      console.error(err);
      alert('Upload error');
    }
  }

  async function removeFileReference(id, filename){
    // Request server to remove reference from the entry and delete file if no other references
    try{
      const resp = await apiFetch(`/api/files/${encodeURIComponent(filename)}?entryId=${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (resp.ok) {
        // Deleted or reference removed successfully on server
        const e = entries.find(x=>x.id===id);
        if(!e || !e.files) return;
        e.files = e.files.filter(f=>f !== filename);
        await saveEntries();
        render();
      } else if (resp.status === 409) {
        // File still referenced elsewhere; remove local reference but file remains on server
        const data = await resp.json().catch(()=>({}));
        alert('File was referenced by other entries; reference removed locally but file not deleted on server.');
        const e = entries.find(x=>x.id===id);
        if(!e || !e.files) return;
        e.files = e.files.filter(f=>f !== filename);
        await saveEntries();
        render();
      } else {
        const txt = await resp.text().catch(()=>resp.statusText);
        alert('Server error removing file: ' + txt);
      }
    }catch(err){
      console.error(err);
      alert('Error contacting server to remove file');
    }
  }
  
  document.getElementById('addBtn').addEventListener('click', ()=>addEntry('applied'));
  document.getElementById('planBtn').addEventListener('click', ()=>addEntry('planned'));
  document.getElementById('qCompany').addEventListener('keydown', (ev)=>{
    if(ev.key === 'Enter'){ ev.preventDefault(); document.getElementById('qRole').focus(); }
  });
  document.getElementById('qRole').addEventListener('keydown', (ev)=>{
    if(ev.key === 'Enter'){ ev.preventDefault(); addEntry('applied'); }
    if(ev.key === 'Tab' && ev.shiftKey === false && ev.altKey){ ev.preventDefault(); addEntry('planned'); }
  });
  
  document.getElementById('logoutBtn').addEventListener('click', async ()=>{
    await fetch('/api/auth/logout', { method: 'POST' }).catch(()=>{});
    location.href = '/login.html';
  });

  (async function init(){
    try {
      const me = await apiFetch('/api/auth/me');
      const { username } = await me.json();
      STORAGE_KEY = 'internship-entries:' + username;
      const label = document.getElementById('whoami');
      if(label) label.textContent = username;
    } catch(e) {
      if(e.message === 'Not logged in') return; // redirecting to login
      /* otherwise offline: fall through to the local cache */
    }
    loadEntries();
  })();
