import { useCallback, useEffect, useState, type RefObject } from 'react';
import {
  canRequestFullscreen,
  exitDocumentFullscreen,
  getFullscreenElement,
  isParticipantsToggleShortcut,
  requestElementFullscreen,
  shouldShowParticipantsPanelByDefault,
} from './fullscreenStage.js';

export interface UseStageFullscreenOptions {
  stageRef: RefObject<HTMLDivElement | null>;
  /** Indica si el contenedor `.stage-area` está montado (false en modo compacto). */
  stageMounted: boolean;
  /** Claves de las transmisiones visibles actualmente en el escenario. */
  availableStreamKeys: readonly string[];
}

export interface StageFullscreenState {
  fullscreenStreamKey: string | null;
  isFullscreen: boolean;
  participantsPanelOpen: boolean;
  toggleFullscreen: (key: string) => void;
  toggleParticipantsPanel: () => void;
}

/**
 * Gestiona el modo pantalla completa del contenedor de escenario (`.stage-area`):
 * sincroniza con `fullscreenchange`, oculta/muestra la tira de participantes (incluyendo
 * el atajo de teclado `P`) y sale automáticamente al desmontar o si desaparece la transmisión.
 */
export function useStageFullscreen({
  stageRef,
  stageMounted,
  availableStreamKeys,
}: UseStageFullscreenOptions): StageFullscreenState {
  const [fullscreenStreamKey, setFullscreenStreamKey] = useState<string | null>(null);
  const [participantsPanelOpen, setParticipantsPanelOpen] = useState(true);

  useEffect(() => {
    const handleFullscreenChange = () => {
      const fsEl = getFullscreenElement();
      if (!stageRef.current || fsEl !== stageRef.current) {
        setFullscreenStreamKey(null);
      }
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
    };
  }, [stageRef]);

  useEffect(() => {
    if (!stageMounted) {
      setFullscreenStreamKey(null);
      return;
    }
    const el = stageRef.current;
    return () => {
      if (el && getFullscreenElement() === el) {
        exitDocumentFullscreen();
      }
    };
  }, [stageRef, stageMounted]);

  const isCurrentStreamAvailable =
    fullscreenStreamKey === null ||
    (stageMounted && availableStreamKeys.includes(fullscreenStreamKey));

  useEffect(() => {
    if (fullscreenStreamKey === null || isCurrentStreamAvailable) return;
    setFullscreenStreamKey(null);
    if (stageRef.current && getFullscreenElement() === stageRef.current) {
      exitDocumentFullscreen();
    }
  }, [fullscreenStreamKey, isCurrentStreamAvailable, stageRef]);

  useEffect(() => {
    if (fullscreenStreamKey === null) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isParticipantsToggleShortcut(event, document.activeElement)) return;
      event.preventDefault();
      setParticipantsPanelOpen((prev) => !prev);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [fullscreenStreamKey]);

  const toggleFullscreen = useCallback(
    (key: string) => {
      const el = stageRef.current;
      if (!el) return;

      if (fullscreenStreamKey === key) {
        setFullscreenStreamKey(null);
        exitDocumentFullscreen();
        return;
      }

      const alreadyFullscreen = getFullscreenElement() === el;
      if (!alreadyFullscreen && !canRequestFullscreen(el)) {
        return;
      }

      setParticipantsPanelOpen(
        shouldShowParticipantsPanelByDefault(window.innerWidth, window.innerHeight),
      );
      setFullscreenStreamKey(key);

      if (!alreadyFullscreen) {
        const res = requestElementFullscreen(el);
        if (!res.started) {
          setFullscreenStreamKey(null);
          return;
        }
        if (res.promise) {
          void res.promise.catch(() => {
            if (getFullscreenElement() !== el) {
              setFullscreenStreamKey((prev) => (prev === key ? null : prev));
            }
          });
        }
      }
    },
    [fullscreenStreamKey, stageRef],
  );

  const toggleParticipantsPanel = useCallback(() => {
    setParticipantsPanelOpen((prev) => !prev);
  }, []);

  return {
    fullscreenStreamKey,
    isFullscreen: fullscreenStreamKey !== null,
    participantsPanelOpen,
    toggleFullscreen,
    toggleParticipantsPanel,
  };
}
