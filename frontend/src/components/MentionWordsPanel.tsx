import { useEffect, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { api } from '../api/client.js';
import { feedback } from '../utils/feedback.js';
import {
  MENTION_WORD_MAX_LENGTH,
  MENTION_WORDS_MAX,
  setMentionWords,
  useMentionWords,
} from '../utils/mentionWords.js';

const WORD_RE = /^[\p{L}\p{N}_.-]+$/u;

/** Same rules as the server, to answer at once; the server also refuses names of people. */
export function checkMentionWord(raw: string, current: readonly string[]): { word: string } | { error: string } {
  const word = raw.trim().replace(/^@+/, '').toLowerCase();
  if (!word) return { error: 'Escribe una palabra.' };
  if (/\s/u.test(word)) return { error: 'Una sola palabra, sin espacios.' };
  if (!WORD_RE.test(word)) return { error: 'Solo letras, números y _ . -' };
  if ([...word].length > MENTION_WORD_MAX_LENGTH) return { error: `Como mucho ${MENTION_WORD_MAX_LENGTH} caracteres.` };
  if (current.includes(word)) return { error: `«@${word}» ya está en la lista.` };
  if (current.length >= MENTION_WORDS_MAX) return { error: `Como mucho ${MENTION_WORDS_MAX} palabras.` };
  return { word };
}

/**
 * «Servidor» tab (admin): the words that mention everyone in the chat. All of them work like
 * «@all»: they ring for every reader and are highlighted. Saving reaches connected clients live.
 */
export function MentionWordsPanel() {
  const saved = useMentionWords();
  const [words, setWords] = useState<string[]>([...saved]);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  // Fresh list from the server when the panel opens (another admin may have changed it).
  useEffect(() => {
    let alive = true;
    api
      .getMentionWords()
      .then((list) => {
        if (!alive) return;
        setMentionWords(list);
        setWords([...list]);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const dirty = words.length !== saved.length || words.some((w, i) => w !== saved[i]);

  const add = () => {
    const result = checkMentionWord(draft, words);
    if ('error' in result) {
      setError(result.error);
      return;
    }
    setWords([...words, result.word]);
    setDraft('');
    setError(null);
    setDone(false);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (words.length === 0) {
      setError('Deja al menos una palabra.');
      return;
    }
    setSaving(true);
    setError(null);
    setDone(false);
    try {
      const next = await api.updateMentionWords(words);
      setMentionWords(next);
      setWords([...next]);
      setDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudieron guardar las palabras');
      feedback('error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="modal-form mention-words" onSubmit={(e) => void handleSubmit(e)} aria-labelledby="mention-words-title">
      <h3 id="mention-words-title" className="section-label">
        Mencionar a todos
      </h3>
      <p className="sound-settings-intro">
        Palabras que, escritas con @ en el chat, avisan a todo el mundo y se resaltan. Todas funcionan igual; cada
        mensaje conserva la que usó quien lo escribió.
      </p>

      <ul className="mention-words-list" aria-label="Palabras para mencionar a todos">
        {words.map((w) => (
          <li key={w} className="mention-word">
            <span>@{w}</span>
            <button
              type="button"
              className="icon-btn-sm"
              aria-label={`Quitar @${w}`}
              title={`Quitar @${w}`}
              disabled={saving || words.length === 1}
              onClick={() => {
                setWords(words.filter((x) => x !== w));
                setDone(false);
                setError(null);
              }}
            >
              <X size={14} />
            </button>
          </li>
        ))}
      </ul>

      <label className="field-label">
        Añadir palabra
        <span className="mention-words-add">
          <input
            type="text"
            value={draft}
            maxLength={MENTION_WORD_MAX_LENGTH + 1}
            placeholder="todos"
            aria-describedby="mention-words-hint"
            disabled={saving}
            onChange={(e) => {
              setDraft(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                add();
              }
            }}
          />
          <button type="button" className="btn-ghost btn-sm" disabled={saving || !draft.trim()} onClick={add}>
            Añadir
          </button>
        </span>
        <small id="mention-words-hint" className="brand-hint">
          Sin espacios ni @; letras, números y _ . - (hasta {MENTION_WORDS_MAX} palabras). No puede ser el nombre de
          alguien.
        </small>
      </label>

      {error && (
        <div className="alert-banner" role="alert">
          {error}
        </div>
      )}
      {done && !dirty && (
        <div className="brand-saved" role="status">
          Guardado. Ya funciona para todo el mundo.
        </div>
      )}

      <div className="modal-actions">
        <button type="submit" className="btn-primary" disabled={saving || !dirty}>
          {saving ? 'Guardando...' : 'Guardar palabras'}
        </button>
      </div>
    </form>
  );
}
