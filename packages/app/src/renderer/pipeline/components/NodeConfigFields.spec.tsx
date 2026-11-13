// ---------------------------------------------------------------------------
// SyncVault — NodeConfigFields tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../i18n/index.js';
import { NodeConfigFields } from './NodeConfigFields.js';
import { PickedFoldersContext } from '../picked-folders.js';

vi.mock('../node-registry.js', () => ({
  getNodeDefinition: vi.fn(),
}));
import { getNodeDefinition } from '../node-registry.js';

// The notice's own behaviour (check, grant, full list) is covered in
// FolderAccessNotice.spec.tsx; here only what the field hands it.
vi.mock('../../components/FolderAccessNotice.js', () => ({
  FolderAccessNotice: (props: {
    path: string | null | undefined;
    autoGrant?: boolean;
    purpose?: string;
  }) =>
    props.path ? (
      <div
        data-testid="folder-access-notice-stub"
        data-path={props.path}
        data-auto-grant={String(props.autoGrant ?? false)}
        data-purpose={props.purpose ?? ''}
      />
    ) : null,
}));

// ---------------------------------------------------------------------------
// Wrapper
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('NodeConfigFields', () => {
  beforeEach(() => {
    vi.mocked(getNodeDefinition).mockReturnValue(undefined);
  });

  // ── Empty state ──────────────────────────────────────────────────────────

  it('shows empty message when no fields defined', () => {
    vi.mocked(getNodeDefinition).mockReturnValue(undefined);
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="local-source"
        config={{}}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    expect(screen.getByText(/Keine Konfiguration/i)).toBeInTheDocument();
  });

  // ── Field rendering ──────────────────────────────────────────────────────

  it('renders a text input for text field type', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSourceDesc',
      icon: 'folder',
      configFields: [
        { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="local-source"
        config={{}}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    const input = document.getElementById('cfg-node-1-host');
    expect(input).toBeInTheDocument();
    expect((input as HTMLInputElement).type).toBe('text');
  });

  // ── onChange callback ────────────────────────────────────────────────────

  it('calls onChange when field value changes', () => {
    const onChange = vi.fn();
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSourceDesc',
      icon: 'folder',
      configFields: [
        { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="local-source"
        config={{}}
        onChange={onChange}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    const input = document.getElementById('cfg-node-1-host') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'my-server.com' } });
    expect(onChange).toHaveBeenCalledWith('host', 'my-server.com');
  });

  // ── Validation ───────────────────────────────────────────────────────────

  it('shows validation error when required field is empty on save', () => {
    const onSave = vi.fn();
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSourceDesc',
      icon: 'folder',
      configFields: [
        { key: 'path', labelKey: 'pipeline.config.path', type: 'path', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="local-source"
        config={{}}
        onChange={vi.fn()}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    fireEvent.click(screen.getByText('Übernehmen'));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Dieses Feld ist erforderlich.');
  });

  // ── Successful save ──────────────────────────────────────────────────────

  // ── Hint text (Task 7, decision b) ──────────────────────────────────────

  it('renders a persistent hint below a field that declares hintKey', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'retention-action',
      category: 'action',
      labelKey: 'pipeline.nodes.retentionAction',
      descriptionKey: 'pipeline.nodes.retentionActionDesc',
      icon: 'trash',
      configFields: [
        {
          key: 'destDir',
          labelKey: 'pipeline.config.retentionDestDir',
          type: 'path',
          hintKey: 'pipeline.config.retentionDestDirHint',
        },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="retention-action"
        config={{}}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    const hint = document.getElementById('cfg-node-1-destDir-hint');
    expect(hint).toBeInTheDocument();
    expect(hint).toHaveTextContent(
      /Bleibt das Feld leer, gilt die Aufbewahrung für alle Zielverzeichnisse dieser Pipeline/,
    );
    const input = document.getElementById('cfg-node-1-destDir');
    expect(input).toHaveAttribute('aria-describedby', 'cfg-node-1-destDir-hint');
  });

  it('renders no hint element when a field has no hintKey', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSourceDesc',
      icon: 'folder',
      configFields: [
        { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="local-source"
        config={{}}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    expect(document.getElementById('cfg-node-1-host-hint')).not.toBeInTheDocument();
  });

  // ── Legacy select values (Task 7 fix round 1) ───────────────────────────
  // A select field whose stored config value was removed from `options`
  // (e.g. pack-action's format field losing '7z') must not render as a
  // blank, unlabeled box — that invites a user to "fix" it by picking a
  // different value, silently changing a setting they never touched.

  it('renders the stored value as a disabled option when it matches legacyOptions', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'pack-action',
      category: 'action',
      labelKey: 'pipeline.nodes.packAction',
      descriptionKey: 'pipeline.nodes.packActionDesc',
      icon: 'archive',
      configFields: [
        {
          key: 'format',
          labelKey: 'pipeline.config.packFormat',
          type: 'select',
          options: [
            { value: 'zip', labelKey: 'pipeline.config.packFormatZip' },
            { value: 'tar.gz', labelKey: 'pipeline.config.packFormatTarGz' },
          ],
          legacyOptions: [{ value: '7z', labelKey: 'pipeline.config.packFormat7z' }],
        },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="pack-action"
        config={{ format: '7z' }}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    const select = document.getElementById('cfg-node-1-format') as HTMLSelectElement;
    expect(select.value).toBe('7z');
    const legacyOption = Array.from(select.options).find((o) => o.value === '7z');
    expect(legacyOption).toBeDefined();
    expect(legacyOption?.disabled).toBe(true);
    expect(legacyOption?.textContent).toContain('7-Zip');
  });

  it('does NOT render a legacy option when the stored value is a normal, offered option', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'pack-action',
      category: 'action',
      labelKey: 'pipeline.nodes.packAction',
      descriptionKey: 'pipeline.nodes.packActionDesc',
      icon: 'archive',
      configFields: [
        {
          key: 'format',
          labelKey: 'pipeline.config.packFormat',
          type: 'select',
          options: [
            { value: 'zip', labelKey: 'pipeline.config.packFormatZip' },
            { value: 'tar.gz', labelKey: 'pipeline.config.packFormatTarGz' },
          ],
          legacyOptions: [{ value: '7z', labelKey: 'pipeline.config.packFormat7z' }],
        },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="pack-action"
        config={{ format: 'zip' }}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    const select = document.getElementById('cfg-node-1-format') as HTMLSelectElement;
    expect(select.options.length).toBe(2);
    expect(Array.from(select.options).some((o) => o.value === '7z')).toBe(false);
  });

  // ── Hidden field keys ────────────────────────────────────────────────────
  // A graph the editor saves through the Job API has no per-step retry: the
  // retry fields the registry attaches to every action node must not be
  // offered there, because nothing would ever read the values.

  describe('hiddenFieldKeys', () => {
    beforeEach(() => {
      vi.mocked(getNodeDefinition).mockReturnValue({
        type: 'filter',
        category: 'action',
        labelKey: 'pipeline.nodes.filter',
        descriptionKey: 'pipeline.nodes.filterDesc',
        icon: 'filter',
        configFields: [
          { key: 'include', labelKey: 'pipeline.config.includePatterns', type: 'text' },
          {
            key: 'retry',
            labelKey: 'pipeline.config.retry',
            type: 'checkbox',
            section: 'advanced',
          },
          {
            key: 'retryCount',
            labelKey: 'pipeline.config.retryCount',
            type: 'number',
            dependsOn: { key: 'retry', value: true },
            section: 'advanced',
          },
        ],
        validPredecessors: [],
        validSuccessors: [],
      });
    });

    function renderFilter(hiddenFieldKeys?: ReadonlySet<string>): void {
      render(
        <NodeConfigFields
          nodeId="node-1"
          nodeType="filter"
          config={{ retry: true }}
          onChange={vi.fn()}
          onSave={vi.fn()}
          onCancel={vi.fn()}
          hiddenFieldKeys={hiddenFieldKeys}
        />,
        { wrapper: Wrapper },
      );
    }

    it('renders every field when no keys are hidden', () => {
      renderFilter();
      expect(document.getElementById('cfg-node-1-include')).toBeInTheDocument();
      expect(document.getElementById('cfg-node-1-retry')).toBeInTheDocument();
      expect(document.getElementById('cfg-node-1-retryCount')).toBeInTheDocument();
    });

    it('omits the hidden fields and keeps the rest', () => {
      renderFilter(new Set(['retry', 'retryCount']));
      expect(document.getElementById('cfg-node-1-include')).toBeInTheDocument();
      expect(document.getElementById('cfg-node-1-retry')).not.toBeInTheDocument();
      expect(document.getElementById('cfg-node-1-retryCount')).not.toBeInTheDocument();
      // The advanced section only held retry fields — it must disappear too.
      expect(document.querySelector('.sv-node-config-panel__advanced')).not.toBeInTheDocument();
    });
  });

  it('calls onSave with config when validation passes', () => {
    const onSave = vi.fn();
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      descriptionKey: 'pipeline.nodes.localSourceDesc',
      icon: 'folder',
      configFields: [
        { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="node-1"
        nodeType="local-source"
        config={{ host: 'example.com' }}
        onChange={vi.fn()}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    fireEvent.click(screen.getByText('Übernehmen'));
    expect(onSave).toHaveBeenCalledWith({ host: 'example.com' });
  });
});

// Review 2026-11-12 #34
describe('NodeConfigFields — values the step schema accepts (#34)', () => {
  it('a field whose condition is met by the default of the other field is shown', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'x',
      category: 'action',
      labelKey: 'pipeline.nodes.filter',
      descriptionKey: 'pipeline.nodes.filterDesc',
      icon: 'filter',
      configFields: [
        {
          key: 'mode',
          labelKey: 'pipeline.config.packFormat',
          type: 'select',
          defaultValue: 'a',
          options: [{ value: 'a', labelKey: 'pipeline.config.packFormatZip' }],
        },
        {
          key: 'minutes',
          labelKey: 'pipeline.config.waitMinutes',
          type: 'number',
          dependsOn: { key: 'mode', value: 'a' },
        },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="n"
        nodeType="x"
        config={{}}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    expect(screen.getByRole('spinbutton')).toBeInTheDocument();
  });
});

// Review 2026-11-12 #76: the editor let the user pick a folder outside the
// allowlist with no check and no grant — the job then failed on every run.
describe('NodeConfigFields — folder access under a path field (#76)', () => {
  const pathDefinition = (category: 'source' | 'destination') => ({
    type: category === 'source' ? 'local-source' : 'local-dest',
    category,
    labelKey: 'pipeline.nodes.localSource',
    descriptionKey: 'pipeline.nodes.localSourceDesc',
    icon: 'folder',
    configFields: [
      { key: 'path', labelKey: 'pipeline.config.path', type: 'path' as const, required: true },
    ],
    validPredecessors: [],
    validSuccessors: [],
  });

  function renderPath(category: 'source' | 'destination', path: string, onChange = vi.fn()) {
    vi.mocked(getNodeDefinition).mockReturnValue(pathDefinition(category));
    const tree = (p: string): React.JSX.Element => (
      <I18nextProvider i18n={i18n}>
        <NodeConfigFields
          nodeId="n"
          nodeType={category === 'source' ? 'local-source' : 'local-dest'}
          config={{ path: p }}
          onChange={onChange}
          onSave={vi.fn()}
          onCancel={vi.fn()}
        />
      </I18nextProvider>
    );
    const utils = render(tree(path));
    return { ...utils, setPath: (p: string) => utils.rerender(tree(p)) };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('checks a typed folder, without granting it on its own', () => {
    renderPath('destination', '/mnt/e/Backup');
    const notice = screen.getByTestId('folder-access-notice-stub');
    expect(notice).toHaveAttribute('data-path', '/mnt/e/Backup');
    expect(notice).toHaveAttribute('data-auto-grant', 'false');
    expect(notice).toHaveAttribute('data-purpose', 'destination');
  });

  it('grants a folder picked in the dialog (the pick is the consent)', async () => {
    vi.stubGlobal('syncvault', { dialog: { openDirectory: async () => '/mnt/e/Picked' } });
    const onChange = vi.fn();
    const { setPath } = renderPath('source', '', onChange);
    fireEvent.click(screen.getByRole('button', { name: /Durchsuchen/i }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('path', '/mnt/e/Picked'));
    setPath('/mnt/e/Picked');
    const notice = screen.getByTestId('folder-access-notice-stub');
    expect(notice).toHaveAttribute('data-auto-grant', 'true');
    expect(notice).toHaveAttribute('data-purpose', 'source');
    // Typed over afterwards: no longer the picked folder, no silent grant.
    setPath('/mnt/e/Picked2');
    expect(screen.getByTestId('folder-access-notice-stub')).toHaveAttribute(
      'data-auto-grant',
      'false',
    );
  });
});

// Review 2026-11-12 (3) #13: the pick lived in the field. Confirming the
// panel unmounted it before the notice granted, and a reopened node no longer
// knew the folder was picked.
describe('NodeConfigFields — picks kept by the editor (#13)', () => {
  afterEach(() => vi.unstubAllGlobals());

  function sourceDef() {
    return {
      type: 'local-source',
      category: 'source' as const,
      labelKey: 'x',
      descriptionKey: 'x',
      icon: 'folder',
      configFields: [{ key: 'path', labelKey: 'pipeline.config.path', type: 'path' as const }],
      validPredecessors: [],
      validSuccessors: [],
    };
  }

  it('reports a pick to the editor', async () => {
    vi.mocked(getNodeDefinition).mockReturnValue(sourceDef());
    vi.stubGlobal('syncvault', { dialog: { openDirectory: async () => 'D:\\praxisdaten' } });
    const onPicked = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <PickedFoldersContext.Provider value={{ picked: new Set(), onPicked }}>
          <NodeConfigFields
            nodeId="n"
            nodeType="local-source"
            config={{ path: '' }}
            onChange={vi.fn()}
            onSave={vi.fn()}
            onCancel={vi.fn()}
          />
        </PickedFoldersContext.Provider>
      </I18nextProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Durchsuchen/i }));
    await waitFor(() => expect(onPicked).toHaveBeenCalledWith('D:\\praxisdaten'));
  });

  it('a freshly opened field grants a folder the editor knows was picked', () => {
    vi.mocked(getNodeDefinition).mockReturnValue(sourceDef());
    render(
      <I18nextProvider i18n={i18n}>
        <PickedFoldersContext.Provider
          value={{ picked: new Set(['D:\\praxisdaten']), onPicked: vi.fn() }}
        >
          <NodeConfigFields
            nodeId="n"
            nodeType="local-source"
            config={{ path: 'D:\\praxisdaten' }}
            onChange={vi.fn()}
            onSave={vi.fn()}
            onCancel={vi.fn()}
          />
        </PickedFoldersContext.Provider>
      </I18nextProvider>,
    );
    expect(screen.getByTestId('folder-access-notice-stub')).toHaveAttribute(
      'data-auto-grant',
      'true',
    );
  });
});

// Review 2026-11-12 (3) #80: a number the service refuses (Aufbewahren 1000,
// 1,5 Tage) was only answered with "try again".
describe('NodeConfigFields — number bounds (#80)', () => {
  it('gives a bounded whole-number field its min, max and step', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'retention-action',
      category: 'action',
      labelKey: 'x',
      descriptionKey: 'x',
      icon: 'trash',
      configFields: [
        {
          key: 'keepCount',
          labelKey: 'pipeline.config.keepCount',
          type: 'number',
          min: 0,
          max: 999,
          integer: true,
        },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <NodeConfigFields
        nodeId="n"
        nodeType="retention-action"
        config={{ keepCount: 3 }}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
      { wrapper: Wrapper },
    );
    const input = screen.getByDisplayValue('3');
    expect(input).toHaveAttribute('min', '0');
    expect(input).toHaveAttribute('max', '999');
    expect(input).toHaveAttribute('step', '1');
  });
});
