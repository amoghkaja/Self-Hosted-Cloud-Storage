import { GiB } from '@familycloud/shared';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Dialog, TooltipProvider } from '../components/ui';
import { expectAccessible, mockFetch, renderWithProviders } from '../test/utils';
import { ByteSizeInput } from './admin/ByteSizeInput';
import { LoginPage } from './auth/LoginPage';
import { RenameDialog } from './files/dialogs';
import { FileView, type ViewItem } from './files/FileView';
import { TrashPage } from './files/OtherViews';

const items: ViewItem[] = ['Photos', 'Recipes', 'notes.txt', 'taxes.pdf'].map((name, i) => ({
  id: `id${i}`,
  name,
  type: name.includes('.') ? 'file' : 'folder',
  mimeType: name.endsWith('.pdf') ? 'application/pdf' : name.endsWith('.txt') ? 'text/plain' : null,
  thumb: 'none',
  size: 100 * i,
  updatedAt: new Date().toISOString(),
}));

describe('FileView', () => {
  it('is a keyboard-operable multi-select grid', async () => {
    const onOpen = vi.fn();
    const onDelete = vi.fn();
    const onSelection = vi.fn();
    renderWithProviders(
      <FileView
        items={items}
        view="list"
        label="Contents of My Files"
        onOpen={onOpen}
        onDelete={onDelete}
        onSelectionChange={onSelection}
        actionsFor={() => [{ id: 'open', label: 'Open', onSelect: () => {} }]}
      />,
    );
    const grid = await screen.findByRole('grid', { name: 'Contents of My Files' });
    const rows = within(grid).getAllByRole('row').slice(1); // skip header
    expect(rows).toHaveLength(4);
    // Roving tabindex: only one row is tabbable.
    expect(rows.filter((r) => r.tabIndex === 0)).toHaveLength(1);

    rows[0]!.focus();
    await userEvent.keyboard('{ArrowDown}');
    await waitFor(() => expect(rows[1]).toHaveFocus());
    await userEvent.keyboard(' ');
    expect(rows[1]).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{Shift>}{ArrowDown}{ArrowDown}{/Shift}');
    await waitFor(() => expect(rows[3]).toHaveAttribute('aria-selected', 'true'));
    expect(rows[2]).toHaveAttribute('aria-selected', 'true');
    expect(rows[0]).toHaveAttribute('aria-selected', 'false');

    await userEvent.keyboard('{Delete}');
    expect(onDelete).toHaveBeenCalledWith(['id1', 'id2', 'id3']);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(rows[1]).toHaveAttribute('aria-selected', 'false'));
    await userEvent.keyboard('{Control>}a{/Control}');
    await waitFor(() =>
      expect(rows.every((r) => r.getAttribute('aria-selected') === 'true')).toBe(true),
    );
    await userEvent.keyboard('{Enter}');
    expect(onOpen).toHaveBeenCalledWith(items[3]);
    await expectAccessible(grid);
  });

  it('Shift+arrows extend from the current item even before anything was selected', async () => {
    const onSelection = vi.fn();
    renderWithProviders(
      <FileView
        items={items}
        view="list"
        label="Files"
        onOpen={() => {}}
        onSelectionChange={onSelection}
        actionsFor={() => []}
      />,
    );
    const grid = await screen.findByRole('grid', { name: 'Files' });
    const rows = within(grid).getAllByRole('row').slice(1);
    rows[0]!.focus(); // tabbing in: no click, no anchor yet
    await userEvent.keyboard('{Shift>}{ArrowDown}{ArrowDown}{/Shift}');
    await waitFor(() => expect(rows[2]).toHaveAttribute('aria-selected', 'true'));
    expect(rows[0]).toHaveAttribute('aria-selected', 'true');
    expect(rows[1]).toHaveAttribute('aria-selected', 'true');
  });

  it('opens the item menu from the keyboard and offers Select', async () => {
    const onSelection = vi.fn();
    renderWithProviders(
      <FileView
        items={items}
        view="list"
        label="Files"
        onOpen={() => {}}
        onSelectionChange={onSelection}
        actionsFor={() => [{ id: 'open', label: 'Open', onSelect: () => {} }]}
      />,
    );
    const rows = within(await screen.findByRole('grid'))
      .getAllByRole('row')
      .slice(1);
    rows[1]!.focus();
    await userEvent.keyboard('{Shift>}{F10}{/Shift}');
    const menu = await screen.findByRole('menu', { name: /Recipes/ });
    // Opened from the keyboard: focus goes into the menu.
    expect(within(menu).getByRole('menuitem', { name: 'Open' })).toHaveFocus();
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Select' }));
    await waitFor(() => expect(rows[1]).toHaveAttribute('aria-selected', 'true'));
  });

  it('offers Select all in the item menu, for touch screens without Ctrl+A', async () => {
    renderWithProviders(
      <FileView
        items={items}
        view="list"
        label="Files"
        onOpen={() => {}}
        onSelectionChange={() => {}}
        actionsFor={() => [{ id: 'open', label: 'Open', onSelect: () => {} }]}
      />,
    );
    const rows = within(await screen.findByRole('grid'))
      .getAllByRole('row')
      .slice(1);
    await userEvent.click(screen.getByRole('button', { name: 'More actions for notes.txt' }));
    const menu = await screen.findByRole('menu');
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Select all' }));
    await waitFor(() =>
      expect(rows.every((r) => r.getAttribute('aria-selected') === 'true')).toBe(true),
    );
    // Focus returns to the row a frame after the menu closes: a menu opened sooner would lose it.
    await waitFor(() => expect(rows[2]).toHaveFocus());
    // Everything is selected: the menu no longer offers it.
    await userEvent.click(screen.getByRole('button', { name: 'More actions for notes.txt' }));
    expect(
      within(await screen.findByRole('menu')).queryByRole('menuitem', { name: 'Select all' }),
    ).toBeNull();
  });

  it('a click opens; the tick or Ctrl/Shift-click selects, and then clicks add and remove', async () => {
    const onOpen = vi.fn();
    renderWithProviders(
      <FileView
        items={items}
        view="list"
        label="Files"
        onOpen={onOpen}
        onSelectionChange={() => {}}
        actionsFor={() => []}
      />,
    );
    const rows = within(await screen.findByRole('grid'))
      .getAllByRole('row')
      .slice(1);
    const selected = () => rows.map((r) => r.getAttribute('aria-selected') === 'true');

    await userEvent.click(rows[2]!);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(items[2]);
    expect(selected()).toEqual([false, false, false, false]);

    await userEvent.click(screen.getByRole('button', { name: 'Select Photos' }));
    expect(selected()).toEqual([true, false, false, false]);
    await userEvent.click(rows[1]!);
    expect(selected()).toEqual([true, true, false, false]);
    await userEvent.click(rows[0]!);
    await userEvent.click(rows[1]!);
    expect(selected()).toEqual([false, false, false, false]);

    const user = userEvent.setup();
    await user.keyboard('{Shift>}');
    await user.click(rows[1]!); // nothing selected yet: starts here
    await user.click(rows[3]!);
    await user.keyboard('{/Shift}{Control>}');
    await user.click(rows[2]!);
    await user.keyboard('{/Control}');
    expect(selected()).toEqual([false, true, false, true]);
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it('a double-click opens once: its second click may land on what the first brought up', async () => {
    const onOpen = vi.fn();
    const onDelete = vi.fn();
    renderWithProviders(
      <FileView
        items={items}
        view="grid"
        label="Files"
        onOpen={onOpen}
        onDelete={onDelete}
        onSelectionChange={() => {}}
        actionsFor={() => []}
      />,
    );
    const recipes = await screen.findByText('Recipes');
    await userEvent.dblClick(recipes);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(items[1]);

    // On another item, or its tick, it does nothing at all: Delete stays with the one opened.
    for (const other of [
      screen.getByText('taxes.pdf'),
      screen.getByRole('button', { name: 'Select taxes.pdf' }),
    ]) {
      await userEvent.pointer([
        { keys: '[MouseLeft]', target: recipes },
        { keys: '[MouseLeft]', target: other },
      ]);
      await userEvent.keyboard('{Delete}');
      expect(onDelete).toHaveBeenLastCalledWith(['id1']);
    }
    expect(onOpen).toHaveBeenCalledTimes(3);

    // While selecting, every click counts.
    await userEvent.click(screen.getByRole('button', { name: 'Select Photos' }));
    await userEvent.dblClick(recipes);
    await userEvent.keyboard('{Delete}');
    expect(onDelete).toHaveBeenLastCalledWith(['id0']);
  });

  it.each([
    [
      'the arrow keys were',
      async (rows: HTMLElement[]) => {
        rows[0]!.focus();
        await userEvent.keyboard('{ArrowDown}');
        await waitFor(() => expect(rows[1]).toHaveFocus());
        await userEvent.keyboard('{ArrowUp}');
        await waitFor(() => expect(rows[0]).toHaveFocus());
      },
    ],
    [
      'a cleared selection was',
      async () => {
        await userEvent.click(screen.getByRole('button', { name: 'Select Photos' }));
        await userEvent.keyboard('{Escape}');
      },
    ],
  ])('after a click, Shift+arrow starts from that item, not from where %s', async (_, before) => {
    const onDelete = vi.fn();
    renderWithProviders(
      <FileView
        items={items}
        view="list"
        label="Files"
        onOpen={() => {}}
        onDelete={onDelete}
        onSelectionChange={() => {}}
        actionsFor={() => []}
      />,
    );
    const rows = within(await screen.findByRole('grid'))
      .getAllByRole('row')
      .slice(1);
    await before(rows);
    await userEvent.click(rows[2]!);
    await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}{Delete}');
    expect(onDelete).toHaveBeenCalledExactlyOnceWith(['id2', 'id3']);
  });

  it('a click drops what the keyboard selected in a list without onSelectionChange', async () => {
    const onDelete = vi.fn();
    renderWithProviders(
      <FileView
        items={items}
        view="list"
        label="Files"
        onOpen={() => {}}
        onDelete={onDelete}
        actionsFor={() => []}
      />,
    );
    const rows = within(await screen.findByRole('grid'))
      .getAllByRole('row')
      .slice(1);
    rows[0]!.focus();
    await userEvent.keyboard(' ');
    expect(rows[0]).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(rows[2]!);
    await userEvent.keyboard('{Delete}');
    expect(onDelete).toHaveBeenCalledExactlyOnceWith(['id2']);
  });

  it('an opened item stays the current one when the list changes around it', async () => {
    const onDelete = vi.fn();
    let land = (_at: number) => {};
    function Harness() {
      const [list, setList] = useState(items);
      const [open, setOpen] = useState(false);
      land = (at) => setList(list.toSpliced(at, 0, { ...items[0]!, id: `new${at}` }));
      return (
        <>
          <FileView
            items={list}
            view="list"
            label="Files"
            onOpen={() => setOpen(true)}
            onDelete={onDelete}
            onSelectionChange={() => {}}
            actionsFor={() => []}
          />
          <Dialog open={open} onOpenChange={setOpen} title="Preview" />
        </>
      );
    }
    renderWithProviders(<Harness />);
    await userEvent.click(await screen.findByRole('row', { name: /Recipes/ }));
    act(() => land(0)); // an upload, sorted above it
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}{Delete}');
    expect(onDelete).toHaveBeenLastCalledWith(['id1', 'id2']);

    // Until the user moves on, here to notes.txt.
    await waitFor(() => expect(screen.getByRole('row', { name: /notes\.txt/ })).toHaveFocus());
    await userEvent.keyboard('{Escape}');
    act(() => land(5));
    await userEvent.keyboard('{Delete}');
    expect(onDelete).toHaveBeenLastCalledWith(['id2']);
  });

  it('has no ticks without onSelectionChange: every click opens', async () => {
    const onOpen = vi.fn();
    renderWithProviders(
      <FileView items={items} view="list" label="Files" onOpen={onOpen} actionsFor={() => []} />,
    );
    const row = await screen.findByRole('row', { name: /Recipes/ });
    expect(screen.queryByRole('button', { name: /^Select/ })).toBeNull();
    const user = userEvent.setup();
    await user.keyboard('{Control>}');
    await user.click(row);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(items[1]);
    expect(row).toHaveAttribute('aria-selected', 'false');
  });

  it('keeps keyboard focus in the list when the focused item is removed', async () => {
    function Harness() {
      const [list, setList] = useState(items);
      return (
        <FileView
          items={list}
          view="list"
          label="Files"
          onOpen={() => {}}
          onDelete={(ids) => setList((l) => l.filter((i) => !ids.includes(i.id)))}
          actionsFor={() => []}
        />
      );
    }
    renderWithProviders(<Harness />);
    const grid = await screen.findByRole('grid');
    within(grid).getAllByRole('row')[2]!.focus(); // "Recipes"
    await userEvent.keyboard('{Delete}');
    await waitFor(() =>
      expect(within(grid).getByRole('row', { name: /notes\.txt/ })).toHaveFocus(),
    );
    // No actions (e.g. a view-only public link): no empty menu button.
    expect(within(grid).queryByRole('button', { name: /More actions/ })).toBeNull();
  });

  it('sort headers announce the current order', async () => {
    const onChange = vi.fn();
    renderWithProviders(
      <FileView
        items={items}
        view="list"
        label="Files"
        onOpen={() => {}}
        actionsFor={() => []}
        sort={{ key: 'name', dir: 'asc', onChange }}
      />,
    );
    const name = await screen.findByRole('columnheader', { name: /Name/ });
    expect(name).toHaveAttribute('aria-sort', 'ascending');
    await userEvent.click(within(name).getByRole('button'));
    expect(onChange).toHaveBeenCalledWith('name', 'desc');
  });

  it('sort headers work from the keyboard instead of opening or selecting an item', async () => {
    const onChange = vi.fn();
    const onOpen = vi.fn();
    const onSelection = vi.fn();
    renderWithProviders(
      <FileView
        items={items}
        view="list"
        label="Files"
        onOpen={onOpen}
        onSelectionChange={onSelection}
        actionsFor={() => []}
        sort={{ key: 'name', dir: 'asc', onChange }}
      />,
    );
    const size = within(await screen.findByRole('columnheader', { name: /Size/ })).getByRole(
      'button',
    );
    size.focus();
    await userEvent.keyboard('{Enter}');
    expect(onChange).toHaveBeenLastCalledWith('size', 'asc');
    await userEvent.keyboard(' ');
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onOpen).not.toHaveBeenCalled();
    const rows = within(screen.getByRole('grid')).getAllByRole('row').slice(1);
    expect(rows.every((r) => r.getAttribute('aria-selected') === 'false')).toBe(true);
  });
});

describe('RenameDialog', () => {
  it('selects the name without its extension, so typing keeps ".jpg"', async () => {
    renderWithProviders(
      <RenameDialog
        node={{ id: 'n1', name: 'Beach day.jpg', type: 'file' }}
        parentId="p"
        onClose={() => {}}
      />,
    );
    const input = await screen.findByLabelText('Name');
    await waitFor(() => expect(input).toHaveFocus());
    await waitFor(() =>
      expect([
        (input as HTMLInputElement).selectionStart,
        (input as HTMLInputElement).selectionEnd,
      ]).toEqual([0, 'Beach day'.length]),
    );
    await userEvent.keyboard('Sunset');
    expect(input).toHaveValue('Sunset.jpg');
  });
});

describe('TrashPage', () => {
  it('shows Restore working, and a second tap does not send it again', async () => {
    const item = {
      id: 't1',
      type: 'file',
      name: 'Blurry photo.jpg',
      size: 31_000,
      mimeType: 'image/jpeg',
      thumb: 'none',
      deletedAt: new Date().toISOString(),
      originalParent: null,
    };
    let finish = () => {};
    const restores: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname.replace('/api/v1', '');
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
      if (init?.method === 'POST' && path === '/trash/t1/restore') {
        restores.push(path);
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return json({
          node: {
            ...item,
            parentId: null,
            ownerId: 'u',
            createdAt: item.deletedAt,
            updatedAt: item.deletedAt,
          },
        });
      }
      if (path === '/trash') return json({ items: [item], retentionDays: 30 });
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    renderWithProviders(<TrashPage />);
    const restore = await screen.findByRole('button', { name: 'Restore' });
    await userEvent.click(restore);
    await waitFor(() => expect(restore).toHaveAttribute('aria-busy', 'true'));
    await userEvent.click(restore);
    expect(restores).toHaveLength(1);
    finish();
    await waitFor(() => expect(restore).not.toHaveAttribute('aria-busy'));
  });
});

describe('LoginPage', () => {
  it('signs in with a second factor when enabled', async () => {
    const me = {
      id: 'u',
      email: 'a@x.com',
      displayName: 'A',
      role: 'member',
      quotaBytes: null,
      usedBytes: 0,
      totpEnabled: true,
      rootNodeId: 'r',
    };
    const calls = mockFetch({
      'GET /auth/setup-status': () => ({
        json: { needsSetup: false, appName: 'Smith Family Cloud' },
      }),
      'GET /auth/me': () => ({
        status: 401,
        json: { code: 'UNAUTHENTICATED', detail: 'Please sign in' },
      }),
      'POST /auth/login': (b) =>
        (b as { password: string }).password === 'right password'
          ? { json: { status: 'mfa_required', mfaToken: 'tok' } }
          : {
              status: 401,
              json: { code: 'INVALID_CREDENTIALS', detail: 'Email or password is incorrect' },
            },
      'POST /auth/login/totp': () => ({ json: { status: 'ok', user: me } }),
    });
    const { container } = renderWithProviders(<LoginPage />, { route: '/login' });
    expect(await screen.findByText('Smith Family Cloud')).toBeInTheDocument();
    await expectAccessible(container);

    await userEvent.type(screen.getByLabelText('Email'), 'a@x.com');
    await userEvent.type(screen.getByLabelText('Password'), 'wrong one');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Email or password is incorrect');

    await userEvent.clear(screen.getByLabelText('Password'));
    await userEvent.type(screen.getByLabelText('Password'), 'right password');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    const code = await screen.findByLabelText('Authentication code');
    const verify = screen.getByRole('button', { name: 'Verify' });
    expect(verify).toBeDisabled();
    await userEvent.type(code, '12ab3456');
    expect(code).toHaveValue('123456');
    await userEvent.click(verify);
    await waitFor(() => expect(calls.some((c) => c.path === '/auth/login/totp')).toBe(true));
    expect(calls.find((c) => c.path === '/auth/login/totp')?.body).toEqual({
      mfaToken: 'tok',
      code: '123456',
    });
  });
});

describe('ByteSizeInput', () => {
  it('keeps what is being typed instead of re-deriving it from bytes', async () => {
    const onChange = vi.fn();
    function Harness() {
      const [v, setV] = useState<number | null>(50 * GiB);
      return (
        <ByteSizeInput
          label="Quota"
          value={v}
          onChange={(b) => {
            onChange(b);
            setV(b);
          }}
        />
      );
    }
    const { container } = render(
      <TooltipProvider>
        <Harness />
      </TooltipProvider>,
    );
    const amount = screen.getByLabelText('Quota amount');
    await userEvent.clear(amount);
    expect(amount).toHaveValue(null); // not snapped back to "0"
    await userEvent.type(amount, '0.125');
    expect(amount).toHaveValue(0.125);
    expect(onChange).toHaveBeenLastCalledWith(Math.round(0.125 * GiB));
    await expectAccessible(container);
  });
});
