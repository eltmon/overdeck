/** PAN-6887: the shared combobox behaviour, as a popup and inline; PAN-6899: in a textarea. */
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useCombobox } from '../useCombobox';

const ALL = ['alpha', 'beta', 'gamma'];

function Field({ onChoose, inline }: { onChoose: (option: string) => void; inline?: boolean }) {
  const [text, setText] = useState('');
  const options = ALL.filter(option => option.includes(text));
  const { open, onTextChange, inputProps, listProps, optionProps } = useCombobox({
    count: options.length, inline, onChoose: index => onChoose(options[index]!),
  });
  return (
    <>
      <input {...inputProps} aria-label="Field" value={text} onChange={event => { setText(event.target.value); onTextChange(); }} />
      {open && <ul {...listProps}>{options.map((option, index) => <li key={option} {...optionProps(index)}>{option}</li>)}</ul>}
    </>
  );
}

function setup(inline = false) {
  const onChoose = vi.fn();
  const onSubmit = vi.fn((event: { preventDefault(): void }) => event.preventDefault());
  const onOuterKey = vi.fn();
  render(<form onSubmit={onSubmit} onKeyDown={event => onOuterKey(event.key)}><Field onChoose={onChoose} inline={inline} /></form>);
  return { onChoose, onSubmit, onOuterKey, input: screen.getByRole('combobox', { name: 'Field' }) };
}

const selected = () => screen.getAllByRole('option').filter(option => option.getAttribute('aria-selected') === 'true');

describe('useCombobox as a popup', () => {
  it('chooses the highlighted option on Enter and keeps the key from submitting the form', () => {
    const { input, onChoose, onSubmit } = setup();
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    // fireEvent returns false when the default action, here the form submit, was prevented.
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    expect(onChoose.mock.calls).toEqual([['beta']]);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('leaves Enter alone when the list is closed or has no option', () => {
    const { input, onChoose } = setup();
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true);
    fireEvent.change(input, { target: { value: 'zzz' } });
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true);
    expect(onChoose).not.toHaveBeenCalled();
  });

  it('points aria-activedescendant at the selected option and stops at both ends', () => {
    const { input } = setup();
    fireEvent.focus(input);
    const expectActive = (text: string) => {
      expect(selected().map(option => option.textContent)).toEqual([text]);
      expect(input.getAttribute('aria-activedescendant')).toBe(selected()[0]!.id);
    };
    expectActive('alpha');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expectActive('alpha');
    for (let i = 0; i < 5; i += 1) fireEvent.keyDown(input, { key: 'ArrowDown' });
    expectActive('gamma');
    expect(input.getAttribute('aria-controls')).toBe(screen.getByRole('listbox').id);
    fireEvent.change(input, { target: { value: 'a' } });
    expectActive('alpha');
  });

  it('closes on Escape without passing the key on, then passes the next one', () => {
    const { input, onOuterKey } = setup();
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onOuterKey).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onOuterKey.mock.calls).toEqual([['Escape']]);
  });

  it('ignores the repeats of a held Enter key', () => {
    const { input, onChoose, onSubmit } = setup();
    fireEvent.focus(input);
    expect(fireEvent.keyDown(input, { key: 'Enter', repeat: true })).toBe(false);
    expect(onChoose).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('does not choose while an input method composes text', () => {
    const { input, onChoose } = setup();
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onChoose).not.toHaveBeenCalled();
  });
});

describe('useCombobox inline', () => {
  it('stays open on Escape and blur, and lets Escape reach the surrounding dialog', () => {
    const { input, onOuterKey } = setup(true);
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.blur(input);
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(onOuterKey.mock.calls).toEqual([['Escape']]);
  });

  it('chooses with a mouse press and highlights the first option again', () => {
    const { input, onChoose } = setup(true);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.mouseDown(screen.getByRole('option', { name: 'gamma' }));
    expect(onChoose.mock.calls).toEqual([['gamma']]);
    expect(selected().map(option => option.textContent)).toEqual(['alpha']);
  });
});

describe('useCombobox multiline', () => {
  function Area({ onChoose }: { onChoose: (option: string) => void }) {
    const [text, setText] = useState('');
    const options = ALL.filter(option => option.includes(text));
    const { open, onTextChange, inputProps, listProps, optionProps } = useCombobox({
      count: options.length, multiline: true, onChoose: index => onChoose(options[index]!),
    });
    return (
      <>
        <textarea {...inputProps} aria-label="Field" value={text} onChange={event => { setText(event.target.value); onTextChange(); }} />
        {open && options.length > 0 && <ul {...listProps}>{options.map((option, index) => <li key={option} {...optionProps(index)}>{option}</li>)}</ul>}
      </>
    );
  }

  function setupArea() {
    const onChoose = vi.fn();
    const onOuterKey = vi.fn();
    render(<div onKeyDown={event => onOuterKey(event.key)}><Area onChoose={onChoose} /></div>);
    const field = screen.getByRole('textbox', { name: 'Field' });
    fireEvent.focus(field);
    return { onChoose, onOuterKey, field };
  }

  it('leaves Shift+Enter to the field while options show', () => {
    const { field, onChoose } = setupArea();
    expect(screen.getByRole('listbox')).toBeTruthy();
    // fireEvent returns true when nothing prevented the default action, here the new line.
    expect(fireEvent.keyDown(field, { key: 'Enter', shiftKey: true })).toBe(true);
    expect(onChoose).not.toHaveBeenCalled();
  });

  it('leaves Enter and the arrows to the field while no option shows', () => {
    const { field, onChoose } = setupArea();
    fireEvent.change(field, { target: { value: 'zzz' } });
    for (const key of ['Enter', 'ArrowDown', 'ArrowUp']) expect(fireEvent.keyDown(field, { key })).toBe(true);
    expect(field.getAttribute('aria-controls')).toBeNull();
    expect(field.getAttribute('aria-activedescendant')).toBeNull();

    fireEvent.change(field, { target: { value: '' } });
    fireEvent.blur(field);
    expect(fireEvent.keyDown(field, { key: 'ArrowDown' })).toBe(true);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onChoose).not.toHaveBeenCalled();
  });

  it('moves the highlight with the arrows and chooses it with Enter', () => {
    const { field, onChoose } = setupArea();
    expect(fireEvent.keyDown(field, { key: 'ArrowDown' })).toBe(false);
    expect(selected().map(option => option.textContent)).toEqual(['beta']);
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(false);
    expect(onChoose.mock.calls).toEqual([['beta']]);
  });

  it('passes Escape to the parent while options show', () => {
    const { field, onOuterKey } = setupArea();
    expect(fireEvent.keyDown(field, { key: 'Escape' })).toBe(true);
    expect(onOuterKey.mock.calls).toEqual([['Escape']]);
  });

  it('keeps the textbox role and points at the highlighted option', () => {
    const { field } = setupArea();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(field.hasAttribute('aria-expanded')).toBe(false);
    expect(field.getAttribute('aria-controls')).toBe(screen.getByRole('listbox').id);
    expect(field.getAttribute('aria-activedescendant')).toBe(selected()[0]!.id);
  });
});
