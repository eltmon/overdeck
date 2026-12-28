import { useState } from 'react';
import { DESIGN_LANGUAGE_IDS, DESIGN_LANGUAGES, isDesignLanguage, type DesignLanguage } from '@overdeck/contracts';
import { DialogChoice } from '../../shared/DialogChoice';
import { Modal } from '../../shared/Modal';
import form from '../../shared/ModalForm.module.css';

const choices = [
  { label: 'Daily digest', effect: 'Send one summary at the end of the day.' },
  { label: 'As changes land', effect: 'Send an update after each merge.' },
];

export function ThemeDialogPreview({ initialTheme, onClose }: { initialTheme: DesignLanguage; onClose: () => void }) {
  const [theme, setTheme] = useState(initialTheme);
  const [answer, setAnswer] = useState('');
  const [selected, setSelected] = useState<number | null>(0);

  return (
    <Modal
      title="Dialog preview"
      description="Try a theme and a sample answer. Nothing is saved or sent."
      previewTheme={theme}
      onClose={onClose}
      footer={<button type="button" className={form.primaryButton} onClick={onClose}>Finish preview</button>}
    >
      <div className={form.form}>
        <label className={form.field}>
          <span className={form.label}>Preview theme</span>
          <select
            className={form.select}
            value={theme}
            onChange={({ target }) => { if (isDesignLanguage(target.value)) setTheme(target.value); }}
          >
            {DESIGN_LANGUAGE_IDS.map(id => <option key={id} value={id}>{DESIGN_LANGUAGES[id].name}</option>)}
          </select>
        </label>
        <fieldset className={form.fieldset}>
          <legend className={form.label}>How should the team get updates?</legend>
          {choices.map((choice, index) => (
            <DialogChoice
              key={choice.label}
              {...choice}
              recommended={index === 0}
              selected={selected === index}
              onClick={() => { setAnswer(''); setSelected(index); }}
            />
          ))}
          <input
            aria-label="Sample answer"
            placeholder="Or type your own answer"
            className={form.input}
            value={answer}
            onChange={event => { setSelected(null); setAnswer(event.target.value); }}
          />
        </fieldset>
      </div>
    </Modal>
  );
}
