import { useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ChevronDown, CirclePlus, MessageCircleMore, MoreVertical, Plus, QrCode, RefreshCw, Search, Server, Settings2, Square, RotateCcw, LogOut, Play } from 'lucide-react'
import type { Connection, WahaSession } from '@/types'
import { phoneFromId } from '@/lib/format'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Spinner } from './Spinner'

interface Props {
  connections: Connection[]
  sessions: WahaSession[]
  selectedConnectionId: string | null
  selectedSession: WahaSession | null
  loading: boolean
  realtime: boolean
  onConnection: (id: string) => void
  onSession: (name: string) => void
  onAddConnection: () => void
  onCreateSession: () => void
  onRefresh: () => void
  onSettings: () => void
  onQr: () => void
  onAction: (action: 'start' | 'stop' | 'restart' | 'logout') => void
}

const statusLabels: Record<string, string> = {
  WORKING: 'Работает', STARTING: 'Запуск', SCAN_QR_CODE: 'Нужен QR', STOPPED: 'Остановлена', FAILED: 'Ошибка',
}

export function SessionPanel(props: Props) {
  const { connections, sessions, selectedConnectionId, selectedSession, loading, realtime } = props
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<'all' | 'working' | 'attention'>('all')
  const scrollRef = useRef<HTMLDivElement>(null)
  const connection = connections.find((item) => item.id === selectedConnectionId)
  const filtered = useMemo(() => sessions.filter((session) => {
    const matches = `${session.name} ${session.me?.pushName ?? ''} ${session.me?.id ?? ''}`.toLowerCase().includes(search.toLowerCase())
    if (!matches) return false
    if (filter === 'working') return session.status === 'WORKING'
    if (filter === 'attention') return session.status !== 'WORKING'
    return true
  }), [sessions, search, filter])
  const virtualizer = useVirtualizer({ count: filtered.length, getScrollElement: () => scrollRef.current, estimateSize: () => 65, overscan: 12 })
  const working = sessions.filter((session) => session.status === 'WORKING').length

  return (
    <aside className="session-panel" aria-label="Серверы и сессии">
      <div className="brand-row">
        <div className="brand-mark"><MessageCircleMore size={21} strokeWidth={2.3} /></div>
        <div><div className="brand-name">WAHA Desk</div><div className="brand-caption">WhatsApp operations</div></div>
        <Button variant="ghost" size="icon" className="ml-auto text-white/70 hover:bg-white/10 hover:text-white" onClick={props.onAddConnection} aria-label="Добавить WAHA-сервер"><Plus size={19} /></Button>
      </div>

      <div className="server-select-wrap">
        <Server size={16} />
        <select value={selectedConnectionId ?? ''} onChange={(event) => props.onConnection(event.target.value)} aria-label="WAHA-сервер">
          {!connections.length && <option value="">Нет подключений</option>}
          {connections.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
        <ChevronDown size={14} className="pointer-events-none" />
      </div>
      {connection && <div className="server-address" title={connection.baseUrl}>{connection.baseUrl.replace(/^https?:\/\//, '')}</div>}

      <div className="session-heading">
        <div><span>Сессии</span><span className="session-count">{sessions.length}</span></div>
        <div className="flex gap-1">
          <Button variant="ghost" size="icon" className="panel-icon-button" onClick={props.onRefresh} aria-label="Обновить сессии"><RefreshCw size={16} /></Button>
          <Button variant="ghost" size="icon" className="panel-icon-button" onClick={props.onCreateSession} disabled={!connection} aria-label="Создать сессию"><CirclePlus size={17} /></Button>
        </div>
      </div>

      <div className="panel-search dark-search">
        <Search size={15} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Найти сессию" aria-label="Поиск сессий" />
      </div>
      <div className="session-filters" role="group" aria-label="Фильтр сессий">
        <button className={cn(filter === 'all' && 'active')} onClick={() => setFilter('all')}>Все</button>
        <button className={cn(filter === 'working' && 'active')} onClick={() => setFilter('working')}>Активные {working}</button>
        <button className={cn(filter === 'attention' && 'active')} onClick={() => setFilter('attention')}>Внимание</button>
      </div>

      <div className="session-scroll" ref={scrollRef}>
        {loading ? <div className="panel-center"><Spinner /><span>Загружаем сессии</span></div>
          : filtered.length ? <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((row) => {
              const session = filtered[row.index]
              return <button key={session.name} data-index={row.index} ref={virtualizer.measureElement} onClick={() => props.onSession(session.name)}
                className={cn('session-row', selectedSession?.name === session.name && 'selected')}
                style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${row.start}px)` }}>
                <span className={cn('status-dot', `status-${session.status.toLowerCase()}`)} />
                <span className="min-w-0 flex-1 text-left"><span className="session-name">{session.name}</span><span className="session-meta">{session.me?.pushName || statusLabels[session.status] || session.status}{session.me?.id ? ` · ${phoneFromId(session.me.id)}` : ''}</span></span>
                {session.status === 'SCAN_QR_CODE' && <QrCode size={15} className="shrink-0 text-amber-300" />}
              </button>
            })}
          </div>
          : <div className="panel-center empty-panel"><MessageCircleMore size={26} /><span>{sessions.length ? 'Ничего не найдено' : 'Создайте первую сессию'}</span>{!sessions.length && connection && <Button size="sm" variant="secondary" onClick={props.onCreateSession}>Создать сессию</Button>}</div>}
      </div>

      {selectedSession && <div className="selected-session-footer">
        <div className="min-w-0"><div className="truncate text-sm font-semibold">{selectedSession.name}</div><div className="realtime-state"><span className={cn('realtime-dot', realtime && 'online')} />{realtime ? 'События в реальном времени' : 'Подключаем события…'}</div></div>
        <Button variant="ghost" size="icon" className="panel-icon-button" onClick={props.onQr} aria-label="QR-код и привязка"><QrCode size={18} /></Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" className="panel-icon-button" aria-label="Действия сессии"><MoreVertical size={18} /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => props.onAction('start')}><Play />Запустить</DropdownMenuItem>
            <DropdownMenuItem onClick={() => props.onAction('restart')}><RotateCcw />Перезапустить</DropdownMenuItem>
            <DropdownMenuItem onClick={() => props.onAction('stop')}><Square />Остановить</DropdownMenuItem>
            <DropdownMenuItem onClick={() => props.onAction('logout')} className="text-red-600"><LogOut />Выйти из аккаунта</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>}
      <button className="settings-link" onClick={props.onSettings}><Settings2 size={16} />Настройки подключения</button>
    </aside>
  )
}
