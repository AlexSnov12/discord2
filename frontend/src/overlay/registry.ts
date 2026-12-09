/**
 * Overlay widget registry. A widget is a React component that reads feed topics; it appears in
 * Ajustes › Overlay with its own switch, opacity and size, and can be dragged in edit mode.
 * Add one by registering it in `widgets/index.ts` (see docs/overlay.md).
 */
import type { ComponentType } from 'react';
import type { OverlayWidgetPrefs } from './prefs.js';

export interface OverlayFeedState {
  /** Latest snapshot per topic (`undefined` = never received). */
  topics: Record<string, unknown>;
  /** Subscribe to one-off events of a topic; returns an unsubscribe function. */
  onEvent: (topic: string, cb: (data: unknown) => void) => () => void;
}

export interface OverlayWidgetProps {
  feed: OverlayFeedState;
  prefs: OverlayWidgetPrefs;
  /** True in edit mode: show a placeholder even with no data, so it can be placed. */
  editing: boolean;
}

export interface OverlayWidgetDef {
  id: string;
  title: string;
  description: string;
  defaults: OverlayWidgetPrefs;
  Component: ComponentType<OverlayWidgetProps>;
}

const widgets = new Map<string, OverlayWidgetDef>();

export function registerOverlayWidget(def: OverlayWidgetDef): void {
  widgets.set(def.id, def);
}

export function listOverlayWidgets(): OverlayWidgetDef[] {
  return [...widgets.values()];
}
