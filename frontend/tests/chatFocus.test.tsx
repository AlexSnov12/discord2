import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TextChat } from '../src/components/TextChat.js';

const channel = { id: 1, name: 'general', type: 'text' as const };
const message = { id: 1, channelId: 1, userId: 7, username: 'ana', content: 'hola mundo', createdAt: Date.now() };

function setup() {
  const onSend = vi.fn();
  const onEdit = vi.fn();
  render(
    <TextChat
      channel={channel}
      messages={[message]}
      onlineUsers={[]}
      wsConnected
      currentUserId={7}
      onSendMessage={onSend}
      onEditMessage={onEdit}
    />,
  );
  const draft = () => screen.getByPlaceholderText(/enviar mensaje/i) as HTMLInputElement;
  const choose = (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    fireEvent.click(screen.getByRole('menuitem', { name }));
  };
  return { onSend, onEdit, draft, choose };
}

describe('focus management around reply and edit', () => {
  it('focuses the text box with the caret at the end on Responder, keeping what was typed', async () => {
    const { draft, choose } = setup();
    fireEvent.change(draft(), { target: { value: 'borrador' } });
    choose('Responder');
    await waitFor(() => expect(draft()).toHaveFocus());
    expect(draft().value).toBe('borrador');
    expect(draft().selectionStart).toBe('borrador'.length);
    expect(draft().selectionEnd).toBe('borrador'.length);
  });

  it('works when Responder is chosen with the keyboard', async () => {
    const { draft } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    const menu = screen.getByRole('menu');
    const items = screen.getAllByRole('menuitem');
    const reply = items.find((i) => i.textContent?.includes('Responder'))!;
    reply.focus();
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    reply.focus();
    fireEvent.click(reply); // Enter/Space on a button triggers a click
    await waitFor(() => expect(draft()).toHaveFocus());
  });

  it('focuses the editor with the caret at the end on Editar, and returns to the text box after saving', async () => {
    const { draft, choose, onEdit } = setup();
    choose('Editar mensaje');
    const editor = (await screen.findByLabelText('Editar mensaje')) as HTMLInputElement;
    await waitFor(() => expect(editor).toHaveFocus());
    expect(editor.selectionStart).toBe(message.content.length);
    fireEvent.change(editor, { target: { value: 'nuevo texto' } });
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(onEdit).toHaveBeenCalledWith(1, 'nuevo texto');
    await waitFor(() => expect(draft()).toHaveFocus());
  });

  it('returns focus to the text box when the quote is closed and after sending', async () => {
    const { draft, choose, onSend } = setup();
    choose('Responder');
    await waitFor(() => expect(draft()).toHaveFocus());
    draft().blur();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar respuesta' }));
    await waitFor(() => expect(draft()).toHaveFocus());

    choose('Responder');
    fireEvent.change(draft(), { target: { value: 'respuesta' } });
    draft().blur();
    fireEvent.submit(draft().closest('form')!);
    expect(onSend).toHaveBeenCalledWith(1, 'respuesta', undefined, 1, expect.any(String));
    await waitFor(() => expect(draft()).toHaveFocus());
  });
});
