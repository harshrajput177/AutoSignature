const express = require('express');
const cors = require('cors');
const multer = require('multer');
const archiver = require('archiver');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createContext, signPdfFile } = require('./signer');

const app = express();
const PORT = process.env.PORT || 5000;
const MAX_FILES_PER_JOB = 1000;

const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const OUTPUTS_DIR = path.join(DATA_DIR, 'outputs');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(OUTPUTS_DIR, { recursive: true });

app.use(cors({ exposedHeaders: ['Content-Disposition'] }));
app.use(express.json());

// In-memory job store
const jobs = new Map();

function sanitizeFilename(name) {
  const base = path.basename(name || 'document.pdf').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  return base.toLowerCase().endsWith('.pdf') ? base : `${base}.pdf`;
}

function getUniqueFilename(dir, desiredName) {
  const ext = path.extname(desiredName);
  const stem = path.basename(desiredName, ext);
  let candidate = desiredName;
  let counter = 1;
  while (fs.existsSync(path.join(dir, candidate))) {
    candidate = `${stem} (${counter})${ext}`;
    counter++;
  }
  return candidate;
}

const pdfStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const job = jobs.get(req.params.jobId);
    if (!job) return cb(new Error('Job not found'));
    cb(null, job.inputDir);
  },
  filename: (req, file, cb) => {
    const job = jobs.get(req.params.jobId);
    if (!job) return cb(new Error('Job not found'));
    const safe = sanitizeFilename(file.originalname);
    const unique = getUniqueFilename(job.inputDir, safe);
    cb(null, unique);
  },
});

const uploadPdfs = multer({
  storage: pdfStorage,
  limits: {
    files: MAX_FILES_PER_JOB,
    fileSize: 50 * 1024 * 1024, // 50 MB per PDF
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf' || file.originalname.toLowerCase().endsWith('.pdf')) {
      cb(null, true);
    } else {
      cb(new Error(`Invalid file type: ${file.originalname}. Only PDF files are allowed.`));
    }
  },
});

const uploadSig = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, maxFiles: MAX_FILES_PER_JOB });
});

// 1. Create a new batch job
app.post('/api/jobs', (req, res) => {
  const jobId = crypto.randomUUID();
  const inputDir = path.join(UPLOADS_DIR, jobId);
  const outputDir = path.join(OUTPUTS_DIR, jobId);
  fs.mkdirSync(inputDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });

  jobs.set(jobId, {
    jobId,
    status: 'uploading',
    inputDir,
    outputDir,
    files: [],
    total: 0,
    processed: 0,
    ok: 0,
    fail: 0,
    currentFile: '',
    results: [],
    error: null,
    createdAt: Date.now(),
  });

  res.json({ jobId, maxFiles: MAX_FILES_PER_JOB });
});

// 2. Upload PDF files (supports chunked uploads up to 1000 PDFs per job)
app.post('/api/jobs/:jobId/files', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.status !== 'uploading') {
    return res.status(400).json({ error: 'Job already started or completed' });
  }

  uploadPdfs.array('pdfs', MAX_FILES_PER_JOB)(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.message });
    }
    const uploaded = req.files || [];
    if (job.files.length + uploaded.length > MAX_FILES_PER_JOB) {
      // Remove excess files
      for (const f of uploaded) {
        fs.rmSync(f.path, { force: true });
      }
      return res.status(400).json({ error: `Maximum ${MAX_FILES_PER_JOB} PDFs allowed per batch.` });
    }

    for (const f of uploaded) {
      job.files.push({
        originalName: f.originalname,
        storedName: f.filename,
        size: f.size,
      });
    }
    job.total = job.files.length;

    res.json({
      jobId: job.jobId,
      added: uploaded.length,
      totalUploaded: job.files.length,
    });
  });
});

// 3. Start signing all uploaded PDFs in the job
app.post('/api/jobs/:jobId/start', uploadSig.single('signature'), (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.files.length === 0) return res.status(400).json({ error: 'No PDF files uploaded' });
  if (job.status !== 'uploading') return res.status(400).json({ error: 'Job already started' });

  const useHindi = req.body.useHindiTransliteration !== 'false' && req.body.useHindiTransliteration !== false;
  const inkColor = req.body.inkColor === 'black' ? [0, 0, 0] : [0.05, 0.1, 0.45];

  let sigBytes = null;
  let sigType = null;
  if (req.file) {
    sigBytes = req.file.buffer;
    sigType = /jpe?g/i.test(req.file.mimetype) || /\.jpe?g$/i.test(req.file.originalname) ? 'jpg' : 'png';
  }

  const ctx = createContext({
    useHindiTransliteration: useHindi,
    nameColor: inkColor,
    sigBytes,
    sigType,
  });

  job.status = 'processing';
  job.total = job.files.length;
  res.json({ jobId: job.jobId, status: 'processing', total: job.total });

  // Process asynchronously in background
  (async () => {
    try {
      for (let i = 0; i < job.files.length; i++) {
        const fileObj = job.files[i];
        job.currentFile = fileObj.storedName;
        const inPath = path.join(job.inputDir, fileObj.storedName);
        const outPath = path.join(job.outputDir, fileObj.storedName);

        try {
          const result = await signPdfFile(inPath, outPath, ctx);
          job.ok++;
          job.results.push({
            file: fileObj.storedName,
            originalName: fileObj.originalName,
            status: result.usedEnglish ? 'OK (English fallback)' : 'OK',
            ok: true,
            nameEn: result.nameEn,
            nameHi: result.nameText,
          });
        } catch (e) {
          job.fail++;
          job.results.push({
            file: fileObj.storedName,
            originalName: fileObj.originalName,
            status: `FAILED: ${e.message}`,
            ok: false,
            nameEn: '',
            nameHi: '',
          });
        }
        job.processed = i + 1;
      }

      // Write report.csv
      const csv = ['file,status,name_en,name_hi']
        .concat(
          job.results.map((r) =>
            [r.file, r.status, r.nameEn, r.nameHi]
              .map((v) => `"${String(v).replace(/"/g, '""')}"`)
              .join(',')
          )
        )
        .join('\n');
      fs.writeFileSync(path.join(job.outputDir, 'report.csv'), '\uFEFF' + csv);

      // Input PDFs are no longer needed once signed; free disk space immediately
      fs.rmSync(job.inputDir, { recursive: true, force: true });

      job.currentFile = '';
      job.completedAt = Date.now();
      job.status = 'done';
    } catch (err) {
      job.status = 'error';
      job.error = err.message;
    }
  })();
});

// 4. Poll job status & progress
app.get('/api/jobs/:jobId/status', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  res.json({
    jobId: job.jobId,
    status: job.status,
    total: job.total,
    processed: job.processed,
    ok: job.ok,
    fail: job.fail,
    currentFile: job.currentFile,
    error: job.error,
    results: job.status === 'done' ? job.results : [],
  });
});

// 5. Download all signed PDFs + report.csv as a single ZIP
app.get('/api/jobs/:jobId/download', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.status !== 'done') return res.status(400).json({ error: 'Job is not finished yet' });

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="signed-pdfs-${job.jobId.slice(0, 8)}.zip"`);

  const archive = archiver('zip', { zlib: { level: 6 } });
  archive.on('error', (err) => {
    console.error('Archive error:', err);
    if (!res.headersSent) res.status(500).end();
  });

  archive.pipe(res);
  archive.directory(job.outputDir, false);
  archive.finalize();
});

// 6. Download single signed PDF
app.get('/api/jobs/:jobId/file/:filename', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const safeName = path.basename(req.params.filename);
  const filePath = path.join(job.outputDir, safeName);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });
  res.download(filePath, safeName);
});

// 7. Download report.csv
app.get('/api/jobs/:jobId/report', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const reportPath = path.join(job.outputDir, 'report.csv');
  if (!fs.existsSync(reportPath)) return res.status(404).json({ error: 'Report not found' });
  res.download(reportPath, 'report.csv');
});

// 8. Cleanup job
app.delete('/api/jobs/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  fs.rmSync(job.inputDir, { recursive: true, force: true });
  fs.rmSync(job.outputDir, { recursive: true, force: true });
  jobs.delete(req.params.jobId);
  res.json({ ok: true });
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

// Serve built frontend if available
const frontendDist = path.join(__dirname, '..', 'frontend', 'dist');
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist));
  app.get('*', (req, res) => {
    res.sendFile(path.join(frontendDist, 'index.html'));
  });
}

// Auto-cleanup completed/stale jobs after 30 minutes to protect disk space
const JOB_TTL_MS = 30 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs.entries()) {
    const refTime = job.completedAt || job.createdAt;
    if (now - refTime > JOB_TTL_MS) {
      fs.rmSync(job.inputDir, { recursive: true, force: true });
      fs.rmSync(job.outputDir, { recursive: true, force: true });
      jobs.delete(id);
    }
  }
}, 10 * 60 * 1000).unref();

app.listen(PORT, () => {
  console.log(`PDF Signer Backend running on http://localhost:${PORT}`);
});
