import React, { useState, useRef, useMemo, useEffect } from 'react';
import {
  FileText,
  Upload,
  Plus,
  X,
  Download,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Trash2,
  Search,
  ArrowRight,
  RotateCcw,
  FileSpreadsheet,
  Heart,
  Sparkles,
  Image as ImageIcon,
} from 'lucide-react';

const MAX_FILES = 1000;
const UPLOAD_CHUNK_SIZE = 50;
const CARDS_PER_PAGE = 120;
const DEFAULT_PROD_API = 'https://autosignature-bofc.onrender.com';
const API_BASE = (
  import.meta.env.VITE_API_URL ||
  (import.meta.env.DEV ? '' : DEFAULT_PROD_API)
).replace(/\/$/, '');

async function parseJsonSafe(res) {
  const text = await res.text();
  if (!text) {
    throw new Error(`Empty response from server (HTTP ${res.status}). Check that the backend is running and VITE_API_URL is set.`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON from server (HTTP ${res.status}). Check backend URL or server logs.`);
  }
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
}

export default function App() {
  const [files, setFiles] = useState([]); // Array<{ id, file }>
  const [stage, setStage] = useState('idle'); // 'idle' | 'ready' | 'processing' | 'done'
  const [isDragging, setIsDragging] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(CARDS_PER_PAGE);

  // Signing options
  const [useHindi, setUseHindi] = useState(true);
  const [inkColor, setInkColor] = useState('blue'); // 'blue' | 'black'
  const [sigImageFile, setSigImageFile] = useState(null);

  // Job & progress state
  const [jobId, setJobId] = useState(null);
  const [phase, setPhase] = useState(''); // 'uploading' | 'signing'
  const [uploadProgress, setUploadProgress] = useState({ done: 0, total: 0 });
  const [jobStatus, setJobStatus] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');

  // Result table filter
  const [resultFilter, setResultFilter] = useState('all'); // 'all' | 'ok' | 'fail'
  const [resultSearch, setResultSearch] = useState('');

  const fileInputRef = useRef(null);
  const sigInputRef = useRef(null);
  const pollTimerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    };
  }, []);

  const addFiles = (incomingList) => {
    setErrorMsg('');
    const pdfs = Array.from(incomingList).filter(
      (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
    );

    if (pdfs.length === 0) {
      setErrorMsg('Please select valid PDF files only.');
      return;
    }

    setFiles((prev) => {
      const remaining = MAX_FILES - prev.length;
      if (remaining <= 0) {
        setErrorMsg(`Maximum limit of ${MAX_FILES} PDFs reached.`);
        return prev;
      }
      const toAdd = pdfs.slice(0, remaining);
      if (pdfs.length > remaining) {
        setErrorMsg(`Added ${toAdd.length} PDFs. Maximum limit is ${MAX_FILES} PDFs per batch.`);
      }
      const mapped = toAdd.map((file, idx) => ({
        id: `${Date.now()}-${prev.length + idx}-${Math.random().toString(36).slice(2, 7)}`,
        file,
      }));
      return [...prev, ...mapped];
    });
    setStage('ready');
  };

  const removeFile = (id) => {
    setFiles((prev) => {
      const next = prev.filter((item) => item.id !== id);
      if (next.length === 0) setStage('idle');
      return next;
    });
  };

  const clearAllFiles = () => {
    setFiles([]);
    setSearchQuery('');
    setVisibleLimit(CARDS_PER_PAGE);
    setErrorMsg('');
    setStage('idle');
  };

  const handleReset = async () => {
    if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    if (jobId) {
      fetch(`${API_BASE}/api/jobs/${jobId}`, { method: 'DELETE' }).catch(() => {});
    }
    setFiles([]);
    setJobId(null);
    setJobStatus(null);
    setPhase('');
    setUploadProgress({ done: 0, total: 0 });
    setErrorMsg('');
    setSearchQuery('');
    setResultSearch('');
    setResultFilter('all');
    setVisibleLimit(CARDS_PER_PAGE);
    setStage('idle');
  };

  const handleDragOver = (e) => {
    e.preventDefault();
    if (stage === 'idle' || stage === 'ready') setIsDragging(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    if (e.currentTarget === e.target) setIsDragging(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragging(false);
    if (stage === 'idle' || stage === 'ready') {
      if (e.dataTransfer.files?.length) {
        addFiles(e.dataTransfer.files);
      }
    }
  };

  const totalSize = useMemo(
    () => files.reduce((acc, item) => acc + item.file.size, 0),
    [files]
  );

  const filteredFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return files;
    return files.filter((item) => item.file.name.toLowerCase().includes(q));
  }, [files, searchQuery]);

  const visibleFiles = useMemo(
    () => filteredFiles.slice(0, visibleLimit),
    [filteredFiles, visibleLimit]
  );

  const startBatchSign = async () => {
    if (files.length === 0) return;
    setErrorMsg('');
    setStage('processing');
    setPhase('uploading');
    setUploadProgress({ done: 0, total: files.length });

    try {
      // 1. Create job
      const jobRes = await fetch(`${API_BASE}/api/jobs`, { method: 'POST' });
      const jobData = await parseJsonSafe(jobRes);
      if (!jobRes.ok) throw new Error(jobData.error || 'Failed to create signing job');
      const { jobId: newJobId } = jobData;
      setJobId(newJobId);

      // 2. Upload files in chunks of 50 so 1,000 PDFs upload reliably
      let uploadedCount = 0;
      for (let i = 0; i < files.length; i += UPLOAD_CHUNK_SIZE) {
        const chunk = files.slice(i, i + UPLOAD_CHUNK_SIZE);
        const formData = new FormData();
        for (const item of chunk) {
          formData.append('pdfs', item.file);
        }

        const upRes = await fetch(`${API_BASE}/api/jobs/${newJobId}/files`, {
          method: 'POST',
          body: formData,
        });
        const upData = await parseJsonSafe(upRes);
        if (!upRes.ok) {
          throw new Error(upData.error || 'Failed to upload PDFs');
        }
        uploadedCount += chunk.length;
        setUploadProgress({ done: uploadedCount, total: files.length });
      }

      // 3. Start signing
      setPhase('signing');
      const startData = new FormData();
      startData.append('useHindiTransliteration', String(useHindi));
      startData.append('inkColor', inkColor);
      if (sigImageFile) {
        startData.append('signature', sigImageFile);
      }

      const startRes = await fetch(`${API_BASE}/api/jobs/${newJobId}/start`, {
        method: 'POST',
        body: startData,
      });
      const startJson = await parseJsonSafe(startRes);
      if (!startRes.ok) {
        throw new Error(startJson.error || 'Failed to start PDF signing');
      }

      // 4. Poll status
      pollTimerRef.current = setInterval(async () => {
        try {
          const stRes = await fetch(`${API_BASE}/api/jobs/${newJobId}/status`);
          if (!stRes.ok) return;
          const data = await parseJsonSafe(stRes);
          setJobStatus(data);

          if (data.status === 'done') {
            clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
            setStage('done');
          } else if (data.status === 'error') {
            clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
            setErrorMsg(data.error || 'Signing failed');
            setStage('ready');
          }
        } catch {
          // ignore transient poll errors
        }
      }, 500);
    } catch (err) {
      setErrorMsg(err.message || 'Something went wrong');
      setStage('ready');
    }
  };

  const filteredResults = useMemo(() => {
    const list = jobStatus?.results || [];
    return list.filter((r) => {
      if (resultFilter === 'ok' && !r.ok) return false;
      if (resultFilter === 'fail' && r.ok) return false;
      if (resultSearch.trim()) {
        const q = resultSearch.trim().toLowerCase();
        return (
          r.file.toLowerCase().includes(q) ||
          (r.nameEn && r.nameEn.toLowerCase().includes(q)) ||
          (r.nameHi && r.nameHi.toLowerCase().includes(q))
        );
      }
      return true;
    });
  }, [jobStatus, resultFilter, resultSearch]);

  const progressPct = useMemo(() => {
    if (phase === 'uploading') {
      return uploadProgress.total
        ? Math.round((uploadProgress.done / uploadProgress.total) * 100)
        : 0;
    }
    if (jobStatus && jobStatus.total) {
      return Math.round((jobStatus.processed / jobStatus.total) * 100);
    }
    return 0;
  }, [phase, uploadProgress, jobStatus]);

  return (
    <div
      className="app-shell"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Hidden File Input (supports up to 1000 PDFs) */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,application/pdf"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) addFiles(e.target.files);
          e.target.value = '';
        }}
      />

      {/* Drag & Drop Overlay */}
      {isDragging && (
        <div className="drop-overlay">
          <div className="drop-overlay-box">
            <Upload size={56} strokeWidth={1.8} />
            <h2>Drop your PDF files here</h2>
            <p>Select up to {MAX_FILES.toLocaleString()} PDFs at once</p>
          </div>
        </div>
      )}

      {/* Top Navbar (iLovePDF style) */}
      <header className="navbar">
        <div className="navbar-left" onClick={stage !== 'processing' ? handleReset : undefined}>
          <div className="logo">
            <span className="logo-i"></span>
            KLK
            <span className="logo-text">PDF</span>
            <span className="logo-badge">SIGNER</span>
          </div>
          <nav className="nav-links">
            <span className="nav-item active">SIGN PDF</span>
            <span className="nav-item">BATCH 1,000 PDFs</span>
            <span className="nav-item">AUTO HINDI</span>
          </nav>
        </div>

        <div className="navbar-right">
          <span className="capacity-pill">
            <Sparkles size={14} />
            Max {MAX_FILES.toLocaleString()} PDFs / batch
          </span>
        </div>
      </header>

      {/* Error Banner */}
      {errorMsg && (
        <div className="error-banner">
          <AlertCircle size={18} />
          <span>{errorMsg}</span>
          <button onClick={() => setErrorMsg('')} aria-label="Dismiss error">
            <X size={16} />
          </button>
        </div>
      )}

      {/* STAGE 1: HERO / SELECT FILES */}
      {stage === 'idle' && (
        <main className="hero-stage">
          <div className="hero-content">
            <h1 className="hero-title">Sign PDF</h1>
            <p className="hero-subtitle">
              Your automated tool to sign up to <strong>1,000 PDFs</strong> at once.
              Extracts customer names, transliterates to Hindi, and applies handwritten
              signatures automatically.
            </p>

            <div className="hero-actions">
              <button
                className="btn-ilovepdf-primary"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={24} />
                <span>Select PDF files</span>
              </button>
              <p className="hero-drop-hint">or drop PDFs here (up to 1,000 files)</p>
            </div>

            <div className="hero-features">
              <div className="feature-chip">
                <CheckCircle2 size={16} color="#e5322d" />
                <span>Batch up to 1,000 PDFs</span>
              </div>
              <div className="feature-chip">
                <CheckCircle2 size={16} color="#e5322d" />
                <span>Auto Hindi Transliteration</span>
              </div>
              <div className="feature-chip">
                <CheckCircle2 size={16} color="#e5322d" />
                <span>1-Click ZIP Download</span>
              </div>
            </div>
          </div>
        </main>
      )}

      {/* STAGE 2: WORKSPACE (FILE GRID + RIGHT SIDEBAR) */}
      {stage === 'ready' && (
        <main className="workspace-stage">
          <section className="workspace-canvas">
            <div className="canvas-toolbar">
              <div className="canvas-stats">
                <strong>
                  {files.length.toLocaleString()} / {MAX_FILES.toLocaleString()}
                </strong>{' '}
                PDF{files.length !== 1 ? 's' : ''} selected ({formatBytes(totalSize)})
              </div>

              <div className="canvas-controls">
                <div className="search-box">
                  <Search size={15} />
                  <input
                    type="text"
                    placeholder="Filter files..."
                    value={searchQuery}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      setVisibleLimit(CARDS_PER_PAGE);
                    }}
                  />
                </div>
                <button className="btn-clear" onClick={clearAllFiles}>
                  <Trash2 size={15} />
                  <span>Clear all</span>
                </button>
              </div>
            </div>

            <div className="pdf-grid">
              {visibleFiles.map((item) => (
                <div key={item.id} className="pdf-card" title={item.file.name}>
                  <button
                    className="pdf-card-remove"
                    onClick={() => removeFile(item.id)}
                    title="Remove file"
                  >
                    <X size={14} />
                  </button>
                  <div className="pdf-card-icon">
                    <FileText size={38} strokeWidth={1.5} color="#e5322d" />
                    <span className="pdf-ext-tag">PDF</span>
                  </div>
                  <div className="pdf-card-name">{item.file.name}</div>
                  <div className="pdf-card-size">{formatBytes(item.file.size)}</div>
                </div>
              ))}
            </div>

            {filteredFiles.length > visibleLimit && (
              <div className="load-more-wrap">
                <button
                  className="btn-load-more"
                  onClick={() => setVisibleLimit((v) => v + CARDS_PER_PAGE)}
                >
                  Show more ({filteredFiles.length - visibleLimit} remaining)
                </button>
              </div>
            )}

            {/* Floating Add More Files Button (iLovePDF style) */}
            {files.length < MAX_FILES && (
              <button
                className="fab-add-files"
                onClick={() => fileInputRef.current?.click()}
                title="Add more PDF files"
              >
                <Plus size={24} />
                <span className="fab-badge">{files.length}</span>
              </button>
            )}
          </section>

          {/* Right Sidebar */}
          <aside className="workspace-sidebar">
            <div className="sidebar-header">
              <h2>Sign PDF</h2>
            </div>

            <div className="sidebar-body">
              <div className="sidebar-info-box">
                Automatically detects <strong>उपभोक्ता का नाम</strong> and places a
                natural handwritten signature on each PDF.
              </div>

              <div className="option-group">
                <label className="option-label">Signature Script</label>
                <div className="segmented-control">
                  <button
                    type="button"
                    className={useHindi ? 'active' : ''}
                    onClick={() => setUseHindi(true)}
                  >
                    Hindi (Auto)
                  </button>
                  <button
                    type="button"
                    className={!useHindi ? 'active' : ''}
                    onClick={() => setUseHindi(false)}
                  >
                    English
                  </button>
                </div>
              </div>

              <div className="option-group">
                <label className="option-label">Ink Color</label>
                <div className="ink-options">
                  <button
                    type="button"
                    className={`ink-card ${inkColor === 'blue' ? 'active' : ''}`}
                    onClick={() => setInkColor('blue')}
                  >
                    <span className="ink-dot blue" />
                    <span>Blue Ink</span>
                  </button>
                  <button
                    type="button"
                    className={`ink-card ${inkColor === 'black' ? 'active' : ''}`}
                    onClick={() => setInkColor('black')}
                  >
                    <span className="ink-dot black" />
                    <span>Black Ink</span>
                  </button>
                </div>
              </div>

              <div className="option-group">
                <label className="option-label">Custom Signature Image (Optional)</label>
                <input
                  ref={sigInputRef}
                  type="file"
                  accept="image/png,image/jpeg"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    if (e.target.files?.[0]) setSigImageFile(e.target.files[0]);
                    e.target.value = '';
                  }}
                />
                {sigImageFile ? (
                  <div className="sig-file-pill">
                    <ImageIcon size={16} />
                    <span>{sigImageFile.name}</span>
                    <button onClick={() => setSigImageFile(null)} title="Remove image">
                      <X size={14} />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn-sig-upload"
                    onClick={() => sigInputRef.current?.click()}
                  >
                    <ImageIcon size={16} />
                    <span>Upload PNG / JPG signature</span>
                  </button>
                )}
              </div>
            </div>

            <div className="sidebar-footer">
              <button className="btn-sign-submit" onClick={startBatchSign}>
                <span>Sign {files.length.toLocaleString()} PDF{files.length !== 1 ? 's' : ''}</span>
                <ArrowRight size={20} />
              </button>
            </div>
          </aside>
        </main>
      )}

      {/* STAGE 3: PROCESSING / UPLOADING */}
      {stage === 'processing' && (
        <main className="center-stage">
          <div className="status-card">
            <div className="spinner-wrap">
              <Loader2 size={48} className="spin" color="#e5322d" />
            </div>
            <h2>
              {phase === 'uploading'
                ? 'Uploading your PDFs...'
                : 'Signing your PDFs...'}
            </h2>
            <p className="status-sub">
              {phase === 'uploading'
                ? `Uploaded ${uploadProgress.done.toLocaleString()} of ${uploadProgress.total.toLocaleString()} files`
                : jobStatus
                ? `Processed ${jobStatus.processed.toLocaleString()} of ${jobStatus.total.toLocaleString()} PDFs`
                : 'Initializing batch signer...'}
            </p>

            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${progressPct}%` }} />
            </div>
            <div className="progress-meta">
              <span>{progressPct}%</span>
              {phase === 'signing' && jobStatus?.currentFile && (
                <span className="current-file">{jobStatus.currentFile}</span>
              )}
            </div>

            {phase === 'signing' && jobStatus && (
              <div className="live-counters">
                <span className="counter ok">Signed: {jobStatus.ok}</span>
                <span className="counter fail">Failed: {jobStatus.fail}</span>
              </div>
            )}
          </div>
        </main>
      )}

      {/* STAGE 4: COMPLETED / DOWNLOAD */}
      {stage === 'done' && jobStatus && (
        <main className="done-stage">
          <div className="done-hero">
            <div className="done-check">
              <CheckCircle2 size={42} color="#16a34a" />
            </div>
            <h1>Your PDFs have been signed!</h1>
            <p>
              {jobStatus.ok.toLocaleString()} of {jobStatus.total.toLocaleString()} PDFs
              signed successfully
              {jobStatus.fail > 0 ? ` (${jobStatus.fail} failed)` : ''}.
            </p>

            <div className="done-actions">
              <a
                className="btn-ilovepdf-primary download-btn"
                href={`${API_BASE}/api/jobs/${jobId}/download`}
                download
              >
                <Download size={24} />
                <span>Download signed PDFs</span>
              </a>

              <div className="done-secondary-actions">
                <a
                  className="btn-outline"
                  href={`${API_BASE}/api/jobs/${jobId}/report`}
                  download="report.csv"
                >
                  <FileSpreadsheet size={18} />
                  <span>Download report.csv</span>
                </a>
                <button className="btn-outline" onClick={handleReset}>
                  <RotateCcw size={18} />
                  <span>Sign more PDFs</span>
                </button>
              </div>
            </div>
          </div>

          {/* Results Summary Table */}
          <div className="results-panel">
            <div className="results-toolbar">
              <div className="result-tabs">
                <button
                  className={resultFilter === 'all' ? 'active' : ''}
                  onClick={() => setResultFilter('all')}
                >
                  All ({jobStatus.total})
                </button>
                <button
                  className={resultFilter === 'ok' ? 'active' : ''}
                  onClick={() => setResultFilter('ok')}
                >
                  Signed ({jobStatus.ok})
                </button>
                <button
                  className={resultFilter === 'fail' ? 'active' : ''}
                  onClick={() => setResultFilter('fail')}
                >
                  Failed ({jobStatus.fail})
                </button>
              </div>

              <div className="search-box">
                <Search size={15} />
                <input
                  type="text"
                  placeholder="Search filename or name..."
                  value={resultSearch}
                  onChange={(e) => setResultSearch(e.target.value)}
                />
              </div>
            </div>

            <div className="results-table-wrap">
              <table className="results-table">
                <thead>
                  <tr>
                    <th>File</th>
                    <th>Status</th>
                    <th>English Name</th>
                    <th>Signed Name</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredResults.slice(0, 200).map((r, idx) => (
                    <tr key={`${r.file}-${idx}`}>
                      <td className="td-file">{r.file}</td>
                      <td>
                        <span className={`status-pill ${r.ok ? 'ok' : 'fail'}`}>
                          {r.status}
                        </span>
                      </td>
                      <td>{r.nameEn || '—'}</td>
                      <td className="td-hindi">{r.nameHi || '—'}</td>
                      <td>
                        {r.ok ? (
                          <a
                            className="link-download"
                            href={`${API_BASE}/api/jobs/${jobId}/file/${encodeURIComponent(r.file)}`}
                            download
                          >
                            <Download size={14} /> PDF
                          </a>
                        ) : (
                          '—'
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {filteredResults.length > 200 && (
                <div className="table-note">
                  Showing first 200 rows. Download the ZIP or report.csv to view all{' '}
                  {filteredResults.length.toLocaleString()} results.
                </div>
              )}
            </div>
          </div>
        </main>
      )}
    </div>
  );
}
