import { useEffect, useState } from 'react'
import { apiBlob } from '@/lib/api'
import { initials } from '@/lib/format'
import { cn } from '@/lib/utils'

interface ImageResult {
  src: string
  url: string | null
  failed: boolean
}

export function ProtectedImage({ src, name, className }: { src: string | null; name: string; className?: string }) {
  const [result, setResult] = useState<ImageResult>({ src: '', url: null, failed: false })

  useEffect(() => {
    if (!src) return
    let active = true
    let url = ''
    apiBlob(src).then((blob) => {
      if (!active || blob.size === 0) return
      url = URL.createObjectURL(blob)
      setResult({ src, url, failed: false })
    }).catch(() => { if (active) setResult({ src, url: null, failed: true }) })
    return () => {
      active = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [src])

  const current = result.src === src ? result : null
  return (
    <div className={cn('avatar', className)} aria-label={name}>
      {src && current?.url && !current.failed
        ? <img src={current.url} alt="" />
        : <span>{initials(name)}</span>}
    </div>
  )
}
