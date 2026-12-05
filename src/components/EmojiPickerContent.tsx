import Picker, { EmojiStyle, Theme } from 'emoji-picker-react'

export default function EmojiPickerContent({ onSelect }: { onSelect: (emoji: string) => void }) {
  return <Picker
    onEmojiClick={(result) => onSelect(result.emoji)}
    emojiStyle={EmojiStyle.NATIVE}
    theme={Theme.LIGHT}
    width={320}
    height={380}
    lazyLoadEmojis
    autoFocusSearch={false}
    searchPlaceholder="Поиск эмодзи"
    previewConfig={{ showPreview: false }}
  />
}
