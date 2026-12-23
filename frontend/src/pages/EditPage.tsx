import { useState, useEffect, useRef } from 'react'
import { useParams, useNavigate, Link } from 'react-router-dom'
import { ArrowLeft, FileText, Upload, Trash2, Check, ArrowRight, FileIcon, X, Lock, Unlock, AlertTriangle, AlertCircle } from 'lucide-react'
import { verifyEditCode, getEntry, updateEntryWithProgress, deleteEntry, formatBytes, type PublicEntry, type ApiError } from '../lib/api'
import { uploadToFileBucket, needsFileBucket, discardUpload, BigUploadError, MAX_TOTAL_BYTES, FILE_LIFETIME_HOURS } from '../lib/bigUpload'
import { isEncrypted, decryptContent, encryptContent, encryptFile } from '../lib/crypto'
import { extractFilesFromDataTransfer } from '../lib/fileDrop'
import { getMimeType } from '../lib/fileTypes'
import DropZone from '../components/DropZone'
import { useSeo } from '../lib/useSeo'

type Step = 'verify' | 'edit'
type Mode  = 'text' | 'file'

export default function EditPage() {
  const { slug }   = useParams<{ slug: string }>()
  const navigate   = useNavigate()

  useSeo({
    title: slug ? `Edit Clip /${slug} | Clip` : 'Edit Clip | Clip',
    description: 'Edit or manage your shared paste and files using your secret edit code.',
    canonicalUrl: slug ? `https://clip.foo.ng/${slug}/edit` : undefined,
    noindex: true,
  })

  // Existing Entry Data
  const [existing,   setExisting]   = useState<PublicEntry | null>(null)
  const [loadingDoc, setLoadingDoc] = useState(true)

  // Step 1 — verify
  const [step,      setStep]      = useState<Step>('verify')
  const [code,      setCode]      = useState('')
  const [verifying, setVerifying] = useState(false)
  const [codeError, setCodeError] = useState<string | null>(null)
  const verifyRef = useRef<HTMLDivElement>(null)

  // Step 2 — edit
  const [mode,              setMode]              = useState<Mode>('text')
  const [content,           setContent]           = useState('')
  const [keptExistingFiles, setKeptExistingFiles] = useState<{ id: string; fileName?: string; fileSize?: number; fileMime?: string }[]>([])
  const [selectedFileIds,   setSelectedFileIds]   = useState<string[]>([])
  const [newFiles,          setNewFiles]          = useState<File[]>([])
  const [toast,             setToast]             = useState<{ message: string; type: 'success' | 'info' | 'error' } | null>(null)
  const [saving,            setSaving]            = useState(false)
  const [deleting,          setDeleting]          = useState(false)
  const [editError,         setEditError]         = useState<string | null>(null)
  const [uploadProgress,    setUploadProgress]    = useState<number | null>(null)

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 3000)
    return () => clearTimeout(t)
  }, [toast])

  // Clipboard paste listener: paste files or screenshots directly (Ctrl+V / Cmd+V)
  useEffect(() => {
    if (step !== 'edit') return

    const handlePaste = async (e: ClipboardEvent) => {
      if (!e.clipboardData) return
      const items = Array.from(e.clipboardData.items || [])
      const fileItems = items.filter(item => item.kind === 'file')

      if (fileItems.length > 0) {
        e.preventDefault()
        const extracted = await extractFilesFromDataTransfer(e.clipboardData)
        if (extracted.length > 0) {
          const renamed = extracted.map(file => {
            const name = file.name === 'image.png' || !file.name
              ? `screenshot_${new Date().toISOString().replace(/[:.]/g, '-')}.png`
              : file.name
            return new File([file], name, { type: file.type || getMimeType(name) })
          })

          setNewFiles(prev => {
            const deduped = renamed.filter(
              nf => !prev.some(pf => pf.name === nf.name && pf.size === nf.size)
            )
            return [...prev, ...deduped]
          })
          if (mode !== 'file') {
            setMode('file')
          }
          setToast({ message: `Added ${renamed.length} file(s) from clipboard!`, type: 'success' })
        }
      }
    }

    window.addEventListener('paste', handlePaste)
    return () => window.removeEventListener('paste', handlePaste)
  }, [step, mode])

  // Encryption states
  const [viewPassword,         setViewPassword]         = useState('')
  const [originalPassword,     setOriginalPassword]     = useState('') // Store original password for validation
  const [isLocked,             setIsLocked]             = useState(false)
  const [decryptPasswordInput, setDecryptPasswordInput] = useState('')
  const [decryptError,         setDecryptError]         = useState(false)

  // Fetch existing document on mount
  useEffect(() => {
    if (!slug) return
    getEntry(slug, `${Date.now()}`)
      .then(async data => {
        if (data) {
          setExisting(data)
          setMode(data.type)
          const kvFiles = data.files && data.files.length > 0
            ? data.files
            : data.fileName ? [{ id: 'f_1', fileName: data.fileName, fileSize: data.fileSize }] : []
          // Files kept in the file bucket appear in the same list; their ids say which upload they belong to
          const bucketFiles = (data.bundles ?? []).filter(b => b.expiresAt > Date.now()).flatMap(b =>
            b.files.map(f => ({ id: `b:${b.id}:${f.n}`, fileName: f.name, fileSize: f.size, fileMime: f.type })))
          if (kvFiles.length + bucketFiles.length > 0) setKeptExistingFiles([...kvFiles, ...bucketFiles])

          if (data.content) {
            if (isEncrypted(data.content)) {
              // Try auto-decryption using cached sessionStorage password
              const sessionPass = sessionStorage.getItem('clip_decrypt_' + slug)
              if (sessionPass) {
                const decrypted = await decryptContent(data.content, sessionPass)
                if (decrypted !== null) {
                  setContent(decrypted === '{"file_lock":true}' ? '' : decrypted)
                  setViewPassword(sessionPass)
                  setOriginalPassword(sessionPass) // Store original password
                } else {
                  setIsLocked(true)
                }
              } else {
                setIsLocked(true)
              }
            } else {
              setContent(data.content)
            }
          }
        }
      })
      .finally(() => setLoadingDoc(false))
  }, [slug])

  // Unlock encrypted paste in editor
  async function handleDecryptEdit() {
    if (!existing?.content || !slug) return
    setDecryptError(false)
    const decrypted = await decryptContent(existing.content, decryptPasswordInput)
    if (decrypted !== null) {
      setContent(decrypted === '{"file_lock":true}' ? '' : decrypted)
      setViewPassword(decryptPasswordInput)
      setOriginalPassword(decryptPasswordInput) // Store original password
      setIsLocked(false)
      sessionStorage.setItem('clip_decrypt_' + slug, decryptPasswordInput)
    } else {
      setDecryptError(true)
    }
  }

  // Verify
  async function handleVerify(e: React.FormEvent) {
    e.preventDefault()
    if (!slug || !code) return
    setVerifying(true)
    setCodeError(null)
    let valid = false
    let problem = 'Incorrect edit code. Please try again.'
    try {
      valid = await verifyEditCode(slug, code)
    } catch (err) {
      problem = (err as ApiError)?.error === 'rate_limited'
        ? 'Too many tries. Please wait a couple of minutes and try again.'
        : 'Could not check the edit code. Check your connection and try again.'
    }
    setVerifying(false)
    if (valid) {
      setStep('edit')
    } else {
      setCodeError(problem)
      verifyRef.current?.classList.remove('animate-shake')
      void verifyRef.current?.offsetWidth // reflow
      verifyRef.current?.classList.add('animate-shake')
      setTimeout(() => verifyRef.current?.classList.remove('animate-shake'), 500)
    }
  }

  // Save
  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    if (!slug) return
    setEditError(null)

    // Validate password hasn't changed if content was originally encrypted
    if (originalPassword && viewPassword && viewPassword !== originalPassword) {
      const confirmed = confirm(
        'Warning: The password has changed.\n\n' +
        'Re-encrypting with a different password will make the paste inaccessible with the old password.\n\n' +
        'Are you sure you want to continue?'
      )
      if (!confirmed) return
    }

    setSaving(true)
    try {
      let finalContent = content
      if (viewPassword) {
        finalContent = await encryptContent(content || '{"file_lock":true}', viewPassword)
      }

      const form = new FormData()
      form.append('editCode', code)
      form.append('content', finalContent)

      const isBucketId = (id: unknown) => typeof id === 'string' && id.startsWith('b:')
      const keptKv = keptExistingFiles.filter(f => !isBucketId(f.id))
      const keptBucket = new Set(keptExistingFiles.filter(f => isBucketId(f.id)).map(f => f.id as string))
      const hadKv = (existing?.files?.length ?? 0) > 0 || !!existing?.fileName
      // Files in the file bucket that were removed from the list
      const removedBucket = (existing?.bundles ?? []).flatMap(bd => bd.files.map(f => ({ id: bd.id, n: f.n })))
        .filter(x => !keptBucket.has(`b:${x.id}:${x.n}`))
      if (removedBucket.length) form.append('removeBundleFiles', JSON.stringify(removedBucket))

      if (keptExistingFiles.length === 0 && newFiles.length === 0) {
        form.append('removeFile', 'true')
      } else if (keptKv.length > 0) {
        keptKv.forEach((f) => { if (f.id) form.append('keepFileIds', f.id) })
      } else if (hadKv) {
        form.append('keepFileIds', '__none__') // every file kept in the clip itself was removed
      }

      // New files: if they and the clip's own files fit a normal share they go with it, otherwise straight to the file bucket
      const keptTotal = keptExistingFiles.reduce((a, f) => a + (f.fileSize || 0), 0)
      const newTotal = newFiles.reduce((a, f) => a + f.size, 0)
      const viaBucket = newFiles.length > 0 && (keptBucket.size > 0 || needsFileBucket([...keptKv.map(f => ({ size: f.fileSize || 0 })), ...newFiles]))
      if (keptTotal + newTotal > MAX_TOTAL_BYTES) { setEditError('Files can be up to 500 MB in total. Remove some, or use Clip Beam to send more directly.'); return }
      if (viaBucket && viewPassword) { setEditError('Password lock works for files up to 50 MB in total. Turn it off to add these files.'); return }

      let upload: { slug: string; token: string } | null = null
      if (viaBucket) {
        setUploadProgress(0)
        try {
          upload = await uploadToFileBucket(newFiles, (pct) => setUploadProgress(Math.round(pct)))
        } catch (err) {
          setEditError(err instanceof BigUploadError ? `Upload failed (${err.code}). Please try again.` : 'Upload failed. Please try again.')
          return
        }
        form.append('bundleId', upload.slug)
        form.append('bundleToken', upload.token)
      } else if (newFiles.length > 0) {
        const filesToUpload: File[] = []
        if (viewPassword) {
          for (const f of newFiles) {
            const enc = await encryptFile(f, viewPassword)
            filesToUpload.push(enc)
          }
        } else {
          filesToUpload.push(...newFiles)
        }
        filesToUpload.forEach((f) => form.append('files', f))
      }

      try {
        await updateEntryWithProgress(slug, form, (pct) => {
          if (newFiles.length > 0 && !viaBucket) setUploadProgress(pct)
        })
      } catch (err) {
        if (upload) discardUpload(upload.slug, upload.token)
        throw err
      }
      if (newFiles.length > 0) {
        setUploadProgress(100)
        await new Promise((r) => setTimeout(r, 800))
      }
      navigate(`/${slug}`)
    } catch (err) {
      const e = err as ApiError
      setEditError(e.error ?? 'Failed to save. Please try again.')
    } finally {
      setSaving(false)
      setUploadProgress(null)
    }
  }

  // Delete
  async function handleDelete() {
    if (!slug || !confirm('Are you sure you want to delete this link? This cannot be undone.')) return
    setDeleting(true)
    try {
      await deleteEntry(slug, code)
      navigate('/')
    } catch (err) {
      setDeleting(false)
      setEditError((err as ApiError)?.error === 'rate_limited'
        ? 'Too many deletions from this network. Please wait a couple of minutes and try again.'
        : 'Could not delete this link. Please try again.')
    }
  }

  // ── Step 1: Verify ──────────────────────────────────────────────────────────
  if (step === 'verify') {
    return (
      <div className="page-wrapper">
        <div className="content-box animate-fade-up" style={{ maxWidth:'480px' }}>
          <div style={{ textAlign:'center', marginBottom:'2rem' }}>
            <Link to={`/${slug}`} style={{ textDecoration:'none', color:'var(--text-muted)', fontSize:'0.8125rem', display:'inline-flex', alignItems:'center', gap:'0.35rem' }}>
              <ArrowLeft size={14} /> Back to /{slug}
            </Link>
            <h1 style={{ fontSize:'1.6rem', marginTop:'0.75rem', color:'#ffffff' }}>Enter edit code</h1>
            <p style={{ color:'var(--text-muted)', fontSize:'0.875rem', marginTop:'0.5rem' }}>
              Only the person who created this link can edit it.
            </p>
          </div>

          <div ref={verifyRef} className="card card-glow" style={{ padding:'2rem' }}>
            <form onSubmit={handleVerify}>
              <div className="field">
                <label className="label">Edit Code</label>
                <input
                  className="input"
                  type="password"
                  autoFocus
                  placeholder="Your secret edit code"
                  value={code}
                  maxLength={128}
                  onChange={e => { setCode(e.target.value); setCodeError(null) }}
                  style={{ borderColor: codeError ? '#ffffff' : undefined }}
                />
                {codeError && <p className="error-msg">{codeError}</p>}
              </div>
              <button
                type="submit"
                className="btn btn-primary btn-full"
                disabled={verifying || code.length < 4 || loadingDoc}
                style={{ marginTop:'1.5rem', gap:'0.5rem' }}
              >
                {verifying ? <><div className="spinner"/>Verifying…</> : <>Verify <ArrowRight size={16} /></>}
              </button>
            </form>
          </div>
        </div>
      </div>
    )
  }

  // ── Step 2: Edit ────────────────────────────────────────────────────────────
  const hasExistingFile = keptExistingFiles.length > 0

  return (
    <div className="page-wrapper" style={{ justifyContent:'flex-start', paddingTop:'3rem' }}>
      <div className="content-box animate-fade-up">
        <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:'1.5rem' }}>
          <div>
            <Link to={`/${slug}`} style={{ textDecoration:'none', color:'var(--text-muted)', fontSize:'0.8125rem', display:'inline-flex', alignItems:'center', gap:'0.35rem' }}>
              <ArrowLeft size={14} /> Cancel
            </Link>
            <h1 style={{ fontSize:'1.6rem', marginTop:'0.4rem', color:'#ffffff' }}>Edit /{slug}</h1>
          </div>
          <button
            className="btn btn-danger"
            onClick={handleDelete}
            disabled={deleting}
            style={{ fontSize:'0.8125rem', gap:'0.4rem' }}
          >
            {deleting ? <div className="spinner"/> : <><Trash2 size={14} /> Delete Link</>}
          </button>
        </div>

        {toast && (
          <div style={{
            position: 'fixed',
            top: '1.5rem',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 9999,
            background: '#18181b',
            border: '1px solid #3f3f46',
            color: '#ffffff',
            padding: '0.6rem 1.25rem',
            borderRadius: '10px',
            fontSize: '0.85rem',
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            gap: '0.5rem',
            boxShadow: '0 8px 30px rgba(0,0,0,0.6)',
          }}>
            <Check size={14} color="#10b981" />
            <span>{toast.message}</span>
          </div>
        )}

        <div className="card card-glow card-content">
          {isLocked ? (
            <div style={{ textAlign:'center', padding:'2.5rem 1rem' }}>
              <div style={{ width:54, height:54, borderRadius:'50%', background:'#121212', border:'1px solid #3f3f46', display:'inline-flex', alignItems:'center', justifyContent:'center', marginBottom:'1.25rem' }}>
                <Lock size={24} color="#ffffff" />
              </div>
              <h3 style={{ fontSize:'1.2rem', fontWeight:700, color:'#ffffff', marginBottom:'0.5rem' }}>Paste is Encrypted</h3>
              <p style={{ fontSize:'0.85rem', color:'var(--text-muted)', marginBottom:'1.75rem', maxWidth:'360px', margin:'0 auto 1.75rem', lineHeight:1.6 }}>
                Enter the view password to decrypt and edit this paste.
              </p>
              <div style={{ display:'flex', gap:'0.6rem', maxWidth:'320px', margin:'0 auto' }}>
                <input
                  className="input"
                  type="password"
                  placeholder="Enter view password…"
                  value={decryptPasswordInput}
                  onChange={e => { setDecryptPasswordInput(e.target.value); setDecryptError(false) }}
                  onKeyDown={e => e.key === 'Enter' && (e.preventDefault(), handleDecryptEdit())}
                  style={{ flex:1 }}
                  autoFocus
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleDecryptEdit}
                  style={{ flexShrink:0, padding:'0 1.25rem' }}
                >
                  <Unlock size={15} />
                </button>
              </div>
              {decryptError && (
                <p style={{ marginTop:'0.75rem', fontSize:'0.8125rem', color:'var(--text-muted)', display:'flex', alignItems:'center', gap:'0.4rem' }}>
                  <AlertCircle size={14} style={{ color: '#ffffff' }} />
                  <span>Wrong password - please try again.</span>
                </p>
              )}
            </div>
          ) : (
            <form onSubmit={handleSave}>
              {/* Mode Tabs */}
              <div style={{ display:'flex', gap:'0.5rem', marginBottom:'2rem', padding:'0.3rem', background:'#000000', borderRadius:'10px', border:'1px solid var(--border)' }}>
                <button
                  type="button"
                  onClick={() => setMode('text')}
                  style={{
                    flex:1, padding:'0.7rem', borderRadius:'8px', cursor:'pointer',
                    fontFamily:'var(--font)', fontSize:'0.875rem', fontWeight:600,
                    display:'flex', alignItems:'center', justifyContent:'center', gap:'0.5rem',
                    transition:'all 150ms ease',
                    background: mode === 'text' ? '#52525b' : 'transparent',
                    color: mode === 'text' ? '#ffffff' : 'var(--text-muted)',
                    border: mode === 'text' ? '1px solid #71717a' : '1px solid transparent',
                  }}
                >
                  <FileText size={16} /> Text
                </button>
                <button
                  type="button"
                  onClick={() => setMode('file')}
                  style={{
                    flex:1, padding:'0.7rem', borderRadius:'8px', cursor:'pointer',
                    fontFamily:'var(--font)', fontSize:'0.875rem', fontWeight:600,
                    display:'flex', alignItems:'center', justifyContent:'center', gap:'0.5rem',
                    transition:'all 150ms ease',
                    background: mode === 'file' ? '#52525b' : 'transparent',
                    color: mode === 'file' ? '#ffffff' : 'var(--text-muted)',
                    border: mode === 'file' ? '1px solid #71717a' : '1px solid transparent',
                  }}
                >
                  <Upload size={16} /> File {hasExistingFile && <Check size={14} style={{ marginLeft: '0.2rem' }} />}
                </button>
              </div>


              <div className="field">
                {mode === 'text' ? (
                  <>
                    <label className="label">Text Content</label>
                    <textarea
                      className="input"
                      style={{ minHeight:'440px', resize:'vertical' }}
                      value={content}
                      onChange={e => setContent(e.target.value)}
                      placeholder="Paste or edit your text here… Markdown supported"
                    />
                  </>
                ) : (
                  <>
                    <label className="label">File Attachment</label>

                    {/* Existing files list with multi-select batch delete */}
                    {keptExistingFiles.length > 0 && (
                      <div style={{ marginBottom:'1.25rem', display:'flex', flexDirection:'column', gap:'0.75rem' }}>
                        <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', flexWrap:'wrap', gap:'0.5rem' }}>
                          <div style={{ display:'flex', alignItems:'center', gap:'0.5rem' }}>
                            <label style={{ display:'flex', alignItems:'center', gap:'0.4rem', cursor:'pointer', userSelect:'none' }}>
                              <input
                                type="checkbox"
                                checked={keptExistingFiles.length > 0 && selectedFileIds.length === keptExistingFiles.length}
                                onChange={e => {
                                  if (e.target.checked) {
                                    setSelectedFileIds(keptExistingFiles.map((f, i) => f.id || String(i)))
                                  } else {
                                    setSelectedFileIds([])
                                  }
                                }}
                                style={{ accentColor:'#71717a', width:14, height:14, cursor:'pointer' }}
                              />
                              <span style={{ fontSize:'0.85rem', fontWeight:600, color:'var(--text-muted)' }}>
                                Existing Files ({keptExistingFiles.length})
                              </span>
                            </label>
                          </div>

                          <div style={{ display:'flex', alignItems:'center', gap:'0.4rem' }}>
                            {selectedFileIds.length > 0 && (
                              <button
                                type="button"
                                className="btn btn-ghost"
                                onClick={() => {
                                  const idSet = new Set(selectedFileIds)
                                  setKeptExistingFiles(prev => prev.filter((f, i) => !idSet.has(f.id || String(i))))
                                  setSelectedFileIds([])
                                  setToast({ message: `Removed ${idSet.size} selected file(s)`, type: 'info' })
                                }}
                                style={{ fontSize:'0.75rem', padding:'0.35rem 0.65rem', gap:'0.3rem', color:'#f87171', border:'1px solid rgba(248,113,113,0.3)' }}
                              >
                                <Trash2 size={13} /> Remove Selected ({selectedFileIds.length})
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-ghost"
                              onClick={() => {
                                setKeptExistingFiles([])
                                setSelectedFileIds([])
                              }}
                              style={{ fontSize:'0.75rem', padding:'0.35rem 0.65rem', gap:'0.3rem', color:'#f87171' }}
                            >
                              <X size={14} /> Remove All
                            </button>
                          </div>
                        </div>

                        {keptExistingFiles.map((item, idx) => {
                          const fileId = item.id || String(idx)
                          const isChecked = selectedFileIds.includes(fileId)
                          return (
                            <div
                              key={fileId}
                              style={{
                                padding:'0.85rem 1.1rem',
                                background: isChecked ? '#141414' : '#000000',
                                border: isChecked ? '1px solid #52525b' : '1px solid var(--border)',
                                borderRadius:'10px',
                                display:'flex',
                                alignItems:'center',
                                justifyContent:'space-between',
                                transition:'all 150ms ease'
                              }}
                            >
                              <div style={{ display:'flex', alignItems:'center', gap:'0.75rem' }}>
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={e => {
                                    if (e.target.checked) {
                                      setSelectedFileIds(prev => [...prev, fileId])
                                    } else {
                                      setSelectedFileIds(prev => prev.filter(id => id !== fileId))
                                    }
                                  }}
                                  style={{ accentColor:'#71717a', width:15, height:15, cursor:'pointer' }}
                                />
                                <FileIcon size={20} color="#ffffff" />
                                <div>
                                  <div style={{ fontSize:'0.9rem', fontWeight:600, color:'#ffffff' }}>{item.fileName}</div>
                                  {item.fileSize && (
                                    <div style={{ fontSize:'0.75rem', color:'var(--text-muted)', marginTop:'2px' }}>{formatBytes(item.fileSize)}</div>
                                  )}
                                </div>
                              </div>
                              <button
                                type="button"
                                className="btn btn-ghost"
                                onClick={() => {
                                  setKeptExistingFiles(prev => prev.filter((_, i) => i !== idx))
                                  setSelectedFileIds(prev => prev.filter(id => id !== fileId))
                                }}
                                style={{ padding:'0.25rem 0.5rem', color:'var(--text-muted)', borderRadius:'6px' }}
                                title="Remove file"
                              >
                                <X size={14} />
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    )}

                    {/* Add new / additional files dropzone */}
                    <div>
                      {keptExistingFiles.length > 0 && (
                        <div style={{ fontSize:'0.85rem', fontWeight:600, color:'var(--text-muted)', marginBottom:'0.5rem' }}>
                          + Add More Files
                        </div>
                      )}
                      <DropZone
                        files={newFiles}
                        onFiles={setNewFiles}
                        allowLarge
                        maxBytes={Math.max(0, MAX_TOTAL_BYTES - keptExistingFiles.reduce((a, f) => a + (f.fileSize || 0), 0))}
                        height="320px"
                        uploadProgress={uploadProgress}
                        uploadingFileNames={newFiles.map(f => f.name)}
                      />
                      <div style={{ fontSize: '0.8125rem', color: 'var(--text-muted)', marginTop: '0.75rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                        <p style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', margin: 0 }}>
                          <AlertTriangle size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                          <span style={{ color: 'var(--text-muted)', fontWeight: 500 }}>{`Files are deleted ${FILE_LIFETIME_HOURS} hours after upload`}</span>
                        </p>
                        <p style={{ margin: 0, paddingLeft: '1.25rem', fontSize: '0.75rem' }}>
                          Entry metadata and text content persist until expiration time.
                        </p>
                      </div>
                    </div>


                  </>
                )}
              </div>

              {editError && (
                <div style={{ marginTop:'1rem', padding:'0.75rem 1rem', background:'#18181b', border:'1px solid #52525b', borderRadius:'10px', fontSize:'0.875rem', color:'#ffffff' }}>
                  {editError}
                </div>
              )}

              <div style={{ display:'flex', justifyContent:'flex-end', marginTop:'1.75rem' }}>
                <button type="submit" className="btn btn-primary" disabled={saving} style={{ padding:'0.75rem 2rem', fontSize:'0.9375rem', gap:'0.5rem' }}>
                  {saving ? <><div className="spinner"/>Saving…</> : <><Check size={18} /> Save Changes</>}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  )
}
