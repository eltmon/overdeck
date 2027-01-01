/** PAN-8200: the icon a person gave a bot, a client, a room or a folder: an avatar of the fixed list, or one emoji. Showing it loads nothing. */
import { type FormEvent, useState } from 'react';
import { isManagedBotIcon, MANAGED_BOT_AVATARS, type ManagedBotAvatar, type ManagedBotIcon } from '@overdeck/contracts';

import formStyles from '../shared/ModalForm.module.css';
import { touchable } from './bot-text';
import { BotAvatar } from './BotAvatar';

const isAvatar = (icon: string): icon is ManagedBotAvatar => (MANAGED_BOT_AVATARS as readonly string[]).includes(icon);

export function BotIcon({ icon }: { icon: ManagedBotIcon }) {
  return isAvatar(icon) ? <BotAvatar avatar={icon} /> : <span aria-hidden="true" className="inline-flex h-4 w-4 items-center justify-center text-sm leading-none">{icon}</span>;
}

const AVATAR_NAMES: Record<ManagedBotAvatar, string> = { bot: 'Robot', wrench: 'Wrench', search: 'Magnifier', shield: 'Shield', book: 'Book', rocket: 'Rocket', chart: 'Chart', bell: 'Bell' };

export function IconForm({ name, icon, onSave, onClose }: { name: string; icon: ManagedBotIcon | null; onSave: (icon: ManagedBotIcon | null) => void; onClose: () => void }) {
  const [emoji, setEmoji] = useState(icon !== null && !isAvatar(icon) ? icon : '');
  const [isWrong, setIsWrong] = useState(false);
  const button = `${formStyles.button} ${touchable}`;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const typed = emoji.trim();
    if (isManagedBotIcon(typed)) onSave(typed);
    else setIsWrong(true);
  };
  return (
    <form aria-label={`Icon of ${name}`} className="my-1 space-y-2 rounded-md border border-border bg-background p-2" onSubmit={submit} onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
      <div className="flex flex-wrap gap-1">
        {MANAGED_BOT_AVATARS.map((avatar, index) => (
          <button key={avatar} type="button" autoFocus={index === 0} aria-label={AVATAR_NAMES[avatar]} aria-pressed={icon === avatar} className={`${button} ${icon === avatar ? 'selected-fill' : ''}`} onClick={() => onSave(avatar)}><BotAvatar avatar={avatar} /></button>
        ))}
      </div>
      <label className="block text-xs text-muted-foreground">Or one emoji
        <input className={`${formStyles.input} ${touchable} mt-1`} maxLength={32} value={emoji} aria-invalid={isWrong || undefined} onChange={(event) => { setIsWrong(false); setEmoji(event.target.value); }} />
      </label>
      {isWrong && <p role="alert" className="text-xs text-destructive">Type exactly one emoji.</p>}
      <div className="flex flex-wrap gap-1">
        <button type="submit" className={button}>Use the emoji</button>
        {icon !== null && <button type="button" className={button} onClick={() => onSave(null)}>Use its own icon</button>}
        <button type="button" className={button} onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}
