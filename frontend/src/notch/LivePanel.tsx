import { AudioLines, Mic, Monitor, PanelsLeftRight, Square, X } from 'lucide-react';
import type { NotchCommand, NotchState } from './state';

interface LiveProps {
  live: NotchState['live'];
  choosing: boolean;
  waiting: boolean;
  toggle: () => void;
  send: (command: NotchCommand) => void;
}

export function LiveButton({ live, choosing, waiting, toggle, send }: LiveProps) {
  return (
    <button
      type="button"
      className={'notch__btn notch__live-toggle' + (live ? ' notch__live-end' : '')}
      aria-expanded={live ? undefined : choosing}
      disabled={waiting && !live}
      onClick={e => {
        e.stopPropagation();
        if (live) send({ type: 'stop' });
        else toggle();
      }}
    >
      {live ? <><Square size={12} fill="currentColor" /> Finalizar</>
        : choosing ? <><X size={14} /> Cancelar</>
        : <><AudioLines size={15} /> En vivo</>}
    </button>
  );
}

export function LivePanel({ live, waiting, send }: LiveProps) {
  const pending = live?.pending;
  return (
    <section className="notch__live-panel" onClick={e => e.stopPropagation()}>
      {pending ? (
        <>
          <div className="notch__live-request">
            {pending.tool === 'open_app' ? 'Abrir ' : ''}<bdi>{pending.value}</bdi>
          </div>
          {pending.tool === 'computer_task' && (
            <p>Claude recibirá capturas de todas las pantallas y podrá usar el ratón y el teclado para esta tarea.</p>
          )}
          <div className="notch__live-actions">
            <button type="button" onClick={() => send({ type: 'live-answer', id: pending.id, allow: false })}>Rechazar</button>
            <button type="button" onClick={() => send({ type: 'live-answer', id: pending.id, allow: true })}>Permitir una vez</button>
          </div>
        </>
      ) : live ? (
        <p>Gemini Live · Puedes interrumpir a Jarvis mientras habla.</p>
      ) : (
        <>
          <p>Gemini Live recibirá tu voz. Si compartes pantalla, también recibirá una imagen por segundo de la principal o de ambas juntas. Puede consumir saldo de tu API.</p>
          <div className="notch__live-actions">
            <button type="button" disabled={waiting} onClick={() => send({ type: 'live-start', mode: 'voice' })}>
              <Mic size={15} /> Solo voz
            </button>
            <button type="button" disabled={waiting} onClick={() => send({ type: 'live-start', mode: 'screen' })}>
              <Monitor size={15} /> Principal
            </button>
            <button type="button" disabled={waiting} onClick={() => send({ type: 'live-start', mode: 'both' })}>
              <PanelsLeftRight size={15} /> Ambas pantallas
            </button>
          </div>
          {waiting && <p role="status">Conectando con Jarvis…</p>}
        </>
      )}
    </section>
  );
}
