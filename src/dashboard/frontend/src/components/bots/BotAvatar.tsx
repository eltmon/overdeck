/** PAN-8186: the icon of a managed bot's avatar id. The ids are a fixed list, so showing a bot loads nothing. */
import { Bell, BookOpen, Bot, ChartColumn, type LucideIcon, Rocket, Search, Shield, Wrench } from 'lucide-react';
import type { ManagedBotAvatar } from '@overdeck/contracts';

const ICONS: Record<ManagedBotAvatar, LucideIcon> = {
  bot: Bot, wrench: Wrench, search: Search, shield: Shield, book: BookOpen, rocket: Rocket, chart: ChartColumn, bell: Bell,
};

export function BotAvatar({ avatar }: { avatar: ManagedBotAvatar }) {
  const Icon = ICONS[avatar];
  return <Icon aria-hidden="true" className="h-4 w-4" />;
}
