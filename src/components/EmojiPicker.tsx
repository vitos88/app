import { lazy, Suspense } from 'react'
import { Spinner } from './Spinner'

const EmojiPickerContent = lazy(() => import('./EmojiPickerContent'))

export function EmojiPicker({ onSelect }: { onSelect: (emoji: string) => void }) {
  return <Suspense fallback={<div className="emoji-picker-loading"><Spinner /></div>}><EmojiPickerContent onSelect={onSelect} /></Suspense>
}
