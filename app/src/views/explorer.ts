import type { GitCommitSummary, NoteDocument, SearchHit, VaultEntry } from '../types';
import { escapeHtml, renderMarkdownPreview } from '../utils/html';

export type EditorTab = 'edit' | 'preview' | 'history';

export interface ExplorerViewState {
  currentDir: string | null;
  entries: VaultEntry[];
  searchText: string;
  searchHits: SearchHit[] | null;
  openNote: NoteDocument | null;
  editorTab: EditorTab;
  fileHistory: GitCommitSummary[];
  selectedDiff: { oid: string; patch: string } | null;
  creatingKind: 'dir' | 'note' | null;
  movingEntry: VaultEntry | null;
}

export interface ExplorerHandlers {
  onNavigateDir: (relDir: string | null) => void;
  onSearch: (text: string) => void;
  onOpenNote: (relPath: string) => void;
  onCloseNote: () => void;
  onSaveNote: (title: string, theme: string | null, tags: string[], body: string) => void;
  onSwitchEditorTab: (tab: EditorTab) => void;
  onInspectCommit: (oid: string) => void;
  onRestoreCommit: (oid: string) => void;
  onStartCreate: (kind: 'dir' | 'note' | null) => void;
  onConfirmCreateDir: (name: string) => void;
  onConfirmCreateNote: (filename: string, title: string) => void;
  onStartMove: (entry: VaultEntry | null) => void;
  onConfirmMove: (fromRel: string, toRel: string) => void;
  onDeleteEntry: (entry: VaultEntry) => void;
}

function renderBreadcrumb(currentDir: string | null): string {
  const segments = currentDir ? currentDir.split('/').filter(Boolean) : [];
  const items = [
    `<li><a href="#explorer" data-nav-dir="">vault</a></li>`,
    ...segments.map((seg, idx) => {
      const path = segments.slice(0, idx + 1).join('/');
      if (idx === segments.length - 1) {
        return `<li><span aria-current="page">${escapeHtml(seg)}</span></li>`;
      }
      return `<li><a href="#explorer" data-nav-dir="${escapeHtml(path)}">${escapeHtml(seg)}</a></li>`;
    }),
  ];
  return `
    <ds-breadcrumb label="Chemin dans le dépôt">
      <ol>${items.join('')}</ol>
    </ds-breadcrumb>
  `;
}

function renderNoteEditor(state: ExplorerViewState): string {
  const note = state.openNote!;
  const title = note.frontmatter?.title ?? note.relative_path.split('/').pop()?.replace(/\.md$/, '') ?? 'Note';
  const theme = note.frontmatter?.theme ?? '';
  const tags = note.frontmatter?.tags.join(', ') ?? '';

  return `
    <section class="v2n-card v2n-stack">
      <div class="v2n-editor-topbar">
        <button id="v2n-close-note" type="button" class="v2n-icon-btn">
          <ds-icon type="left"></ds-icon>
          <span>Retour</span>
        </button>
        <code class="v2n-muted">${escapeHtml(note.relative_path)}</code>
      </div>

      <div class="v2n-seg-tabs" role="tablist" aria-label="Mode d'affichage de la note">
        <button type="button" role="tab" class="v2n-icon-btn ${state.editorTab === 'edit' ? 'v2n-icon-btn--primary' : ''}" data-editor-tab="edit">
          <ds-icon type="pencil"></ds-icon><span>Éditer</span>
        </button>
        <button type="button" role="tab" class="v2n-icon-btn ${state.editorTab === 'preview' ? 'v2n-icon-btn--primary' : ''}" data-editor-tab="preview">
          <ds-icon type="eye"></ds-icon><span>Aperçu</span>
        </button>
        <button type="button" role="tab" class="v2n-icon-btn ${state.editorTab === 'history' ? 'v2n-icon-btn--primary' : ''}" data-editor-tab="history">
          <ds-icon type="ccw"></ds-icon><span>Historique Git (${state.fileHistory.length})</span>
        </button>
      </div>

      ${
        state.editorTab === 'edit'
          ? `
            <form id="v2n-note-editor-form" class="v2n-stack">
              <div class="v2n-grid-2">
                <ds-field label="Titre">
                  <input type="text" name="title" value="${escapeHtml(title)}" required />
                </ds-field>
                <ds-field label="Thème">
                  <input type="text" name="theme" value="${escapeHtml(theme)}" placeholder="ex: Theme-A" />
                </ds-field>
              </div>
              <ds-field label="Tags (séparés par des virgules)">
                <input type="text" name="tags" value="${escapeHtml(tags)}" placeholder="mobile, idee" />
              </ds-field>

              <div class="v2n-md-toolbar" aria-label="Mise en forme Markdown">
                <button type="button" class="v2n-chip" data-md-insert="\n## Section\n">H2</button>
                <button type="button" class="v2n-chip" data-md-insert="\n- ">Liste</button>
                <button type="button" class="v2n-chip" data-md-insert="\n- [ ] ">Tâche</button>
                <button type="button" class="v2n-chip" data-md-insert="**texte**">Gras</button>
                <button type="button" class="v2n-chip" data-md-insert="\`code\`">Code</button>
              </div>

              <ds-field label="Contenu Markdown">
                <textarea id="v2n-note-body" name="body" rows="12">${escapeHtml(note.body)}</textarea>
              </ds-field>

              <div class="v2n-actions-row">
                <button type="submit" class="v2n-icon-btn v2n-icon-btn--primary">
                  <ds-icon type="ok"></ds-icon>
                  <span>Enregistrer & committer</span>
                </button>
              </div>
            </form>
          `
          : state.editorTab === 'preview'
            ? `
              <article class="v2n-md-preview">
                ${renderMarkdownPreview(note.body)}
              </article>
            `
            : `
              <div class="v2n-stack">
                ${
                  state.fileHistory.length === 0
                    ? '<p class="v2n-muted">Aucun commit enregistré pour ce fichier.</p>'
                    : state.fileHistory
                        .map(
                          (c) => `
                            <div class="v2n-commit-row">
                              <div>
                                <code>${escapeHtml(c.short_oid)}</code>
                                <strong>${escapeHtml(c.message)}</strong>
                                <div class="v2n-muted">${escapeHtml(c.author)} · ${escapeHtml(c.timestamp)}</div>
                              </div>
                              <div class="v2n-actions-row">
                                <button type="button" class="v2n-icon-btn" data-inspect-commit="${escapeHtml(c.oid)}">Diff</button>
                                <button type="button" class="v2n-icon-btn" data-restore-commit="${escapeHtml(c.oid)}">Restaurer</button>
                              </div>
                            </div>
                          `,
                        )
                        .join('')
                }
                ${
                  state.selectedDiff
                    ? `<pre class="v2n-md-code"><code>${escapeHtml(state.selectedDiff.patch)}</code></pre>`
                    : ''
                }
              </div>
            `
      }
    </section>
  `;
}

export function renderExplorerView(state: ExplorerViewState): string {
  if (state.openNote) {
    return renderNoteEditor(state);
  }

  return `
    <section class="v2n-card v2n-stack">
      ${renderBreadcrumb(state.currentDir)}

      <form id="v2n-search-form" class="v2n-inline-form">
        <ds-field label="Rechercher dans le dépôt">
          <input
            id="v2n-search-input"
            type="search"
            value="${escapeHtml(state.searchText)}"
            placeholder="Mot-clé, titre ou tag…"
          />
        </ds-field>
        <button type="submit" class="v2n-icon-btn">
          <ds-icon type="search"></ds-icon>
          <span>Chercher</span>
        </button>
      </form>

      <div class="v2n-actions-row">
        <button id="v2n-new-dir-btn" type="button" class="v2n-icon-btn">
          <ds-icon type="folder"></ds-icon>
          <span>Nouveau dossier</span>
        </button>
        <button id="v2n-new-note-btn" type="button" class="v2n-icon-btn v2n-icon-btn--primary">
          <ds-icon type="plus"></ds-icon>
          <span>Nouvelle note</span>
        </button>
      </div>

      ${
        state.creatingKind === 'dir'
          ? `
            <form id="v2n-create-dir-form" class="v2n-subform">
              <ds-field label="Nom du dossier">
                <input name="dirName" type="text" placeholder="ex: Theme-B" required />
              </ds-field>
              <div class="v2n-actions-row">
                <button type="submit" class="v2n-icon-btn v2n-icon-btn--primary">Créer</button>
                <button type="button" class="v2n-icon-btn" data-cancel-subform>Annuler</button>
              </div>
            </form>
          `
          : state.creatingKind === 'note'
            ? `
              <form id="v2n-create-note-form" class="v2n-subform">
                <ds-field label="Titre de la note">
                  <input name="title" type="text" placeholder="ex: Idées projet" required />
                </ds-field>
                <ds-field label="Nom du fichier (.md)">
                  <input name="filename" type="text" placeholder="ex: idees-projet.md" required />
                </ds-field>
                <div class="v2n-actions-row">
                  <button type="submit" class="v2n-icon-btn v2n-icon-btn--primary">Créer</button>
                  <button type="button" class="v2n-icon-btn" data-cancel-subform>Annuler</button>
                </div>
              </form>
            `
            : ''
      }

      ${
        state.movingEntry
          ? `
            <form id="v2n-move-form" class="v2n-subform">
              <ds-field label="Nouveau chemin relatif pour « ${escapeHtml(state.movingEntry.name)} »">
                <input name="targetPath" type="text" value="${escapeHtml(state.movingEntry.relative_path)}" required />
              </ds-field>
              <div class="v2n-actions-row">
                <button type="submit" class="v2n-icon-btn v2n-icon-btn--primary">Déplacer / Renommer</button>
                <button type="button" class="v2n-icon-btn" data-cancel-move>Annuler</button>
              </div>
            </form>
          `
          : ''
      }
    </section>

    <section class="v2n-card v2n-stack">
      ${
        state.searchHits !== null
          ? `
            <div class="v2n-list-header">
              <strong>Résultats (${state.searchHits.length})</strong>
              <button id="v2n-clear-search" type="button" class="v2n-chip">Effacer la recherche</button>
            </div>
            ${
              state.searchHits.length === 0
                ? '<p class="v2n-muted">Aucune note trouvée.</p>'
                : state.searchHits
                    .map(
                      (hit) => `
                        <div class="v2n-entry-row">
                          <button type="button" class="v2n-entry-main" data-open-note="${escapeHtml(hit.relative_path)}">
                            <ds-icon type="doc"></ds-icon>
                            <div>
                              <strong>${escapeHtml(hit.title)}</strong>
                              <div class="v2n-muted">${escapeHtml(hit.relative_path)} · ${escapeHtml(hit.snippet)}</div>
                            </div>
                          </button>
                        </div>
                      `,
                    )
                    .join('')
            }
          `
          : state.entries.length === 0
            ? '<p class="v2n-muted">Ce dossier est vide.</p>'
            : state.entries
                .map(
                  (entry) => `
                    <div class="v2n-entry-row">
                      <button
                        type="button"
                        class="v2n-entry-main"
                        ${
                          entry.kind === 'directory'
                            ? `data-open-dir="${escapeHtml(entry.relative_path)}"`
                            : `data-open-note="${escapeHtml(entry.relative_path)}"`
                        }
                      >
                        <ds-icon type="${entry.kind === 'directory' ? 'folder' : 'doc'}"></ds-icon>
                        <span>${escapeHtml(entry.name)}</span>
                      </button>
                      <div class="v2n-entry-actions">
                        <button
                          type="button"
                          class="v2n-icon-btn"
                          aria-label="Déplacer ou renommer ${escapeHtml(entry.name)}"
                          data-move-entry="${escapeHtml(entry.relative_path)}"
                        >
                          <ds-icon type="pencil"></ds-icon>
                        </button>
                        <button
                          type="button"
                          class="v2n-icon-btn v2n-icon-btn--danger"
                          aria-label="Supprimer ${escapeHtml(entry.name)}"
                          data-delete-entry="${escapeHtml(entry.relative_path)}"
                        >
                          <ds-icon type="trash"></ds-icon>
                        </button>
                      </div>
                    </div>
                  `,
                )
                .join('')
      }
    </section>
  `;
}

export function bindExplorerEvents(
  container: HTMLElement,
  state: ExplorerViewState,
  handlers: ExplorerHandlers,
): void {
  if (state.openNote) {
    container
      .querySelector<HTMLButtonElement>('#v2n-close-note')
      ?.addEventListener('click', () => handlers.onCloseNote());

    container.querySelectorAll<HTMLButtonElement>('[data-editor-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.editorTab as EditorTab | undefined;
        if (tab) handlers.onSwitchEditorTab(tab);
      });
    });

    const textarea = container.querySelector<HTMLTextAreaElement>('#v2n-note-body');
    container.querySelectorAll<HTMLButtonElement>('[data-md-insert]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!textarea) return;
        const snippet = btn.dataset.mdInsert ?? '';
        const start = textarea.selectionStart ?? textarea.value.length;
        const end = textarea.selectionEnd ?? textarea.value.length;
        textarea.value =
          textarea.value.slice(0, start) + snippet + textarea.value.slice(end);
        textarea.focus();
      });
    });

    container
      .querySelector<HTMLFormElement>('#v2n-note-editor-form')
      ?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const form = ev.currentTarget as HTMLFormElement;
        const fd = new FormData(form);
        const title = String(fd.get('title') ?? '').trim();
        const themeRaw = String(fd.get('theme') ?? '').trim();
        const tags = String(fd.get('tags') ?? '')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);
        const body = String(fd.get('body') ?? '');
        handlers.onSaveNote(title, themeRaw || null, tags, body);
      });

    container.querySelectorAll<HTMLButtonElement>('[data-inspect-commit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const oid = btn.dataset.inspectCommit;
        if (oid) handlers.onInspectCommit(oid);
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-restore-commit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const oid = btn.dataset.restoreCommit;
        if (oid) handlers.onRestoreCommit(oid);
      });
    });
    return;
  }

  container.querySelectorAll<HTMLAnchorElement>('[data-nav-dir]').forEach((link) => {
    link.addEventListener('click', (ev) => {
      ev.preventDefault();
      const target = link.dataset.navDir ?? '';
      handlers.onNavigateDir(target || null);
    });
  });

  container.querySelector<HTMLFormElement>('#v2n-search-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const q = container.querySelector<HTMLInputElement>('#v2n-search-input')?.value.trim() ?? '';
    handlers.onSearch(q);
  });

  container
    .querySelector<HTMLButtonElement>('#v2n-clear-search')
    ?.addEventListener('click', () => handlers.onSearch(''));

  container
    .querySelector<HTMLButtonElement>('#v2n-new-dir-btn')
    ?.addEventListener('click', () => handlers.onStartCreate('dir'));

  container
    .querySelector<HTMLButtonElement>('#v2n-new-note-btn')
    ?.addEventListener('click', () => handlers.onStartCreate('note'));

  container
    .querySelector<HTMLButtonElement>('[data-cancel-subform]')
    ?.addEventListener('click', () => handlers.onStartCreate(null));

  container
    .querySelector<HTMLButtonElement>('[data-cancel-move]')
    ?.addEventListener('click', () => handlers.onStartMove(null));

  container
    .querySelector<HTMLFormElement>('#v2n-create-dir-form')
    ?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.currentTarget as HTMLFormElement);
      const name = String(fd.get('dirName') ?? '').trim();
      if (name) handlers.onConfirmCreateDir(name);
    });

  container
    .querySelector<HTMLFormElement>('#v2n-create-note-form')
    ?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.currentTarget as HTMLFormElement);
      const title = String(fd.get('title') ?? '').trim();
      let filename = String(fd.get('filename') ?? '').trim();
      if (filename && !filename.toLowerCase().endsWith('.md')) {
        filename = `${filename}.md`;
      }
      if (title && filename) handlers.onConfirmCreateNote(filename, title);
    });

  container.querySelector<HTMLFormElement>('#v2n-move-form')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (!state.movingEntry) return;
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    const targetPath = String(fd.get('targetPath') ?? '').trim();
    if (targetPath && targetPath !== state.movingEntry.relative_path) {
      handlers.onConfirmMove(state.movingEntry.relative_path, targetPath);
    }
  });

  container.querySelectorAll<HTMLButtonElement>('[data-open-dir]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rel = btn.dataset.openDir;
      if (rel) handlers.onNavigateDir(rel);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-open-note]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rel = btn.dataset.openNote;
      if (rel) handlers.onOpenNote(rel);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-move-entry]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const entry = state.entries.find((e) => e.relative_path === btn.dataset.moveEntry);
      if (entry) handlers.onStartMove(entry);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-delete-entry]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const entry = state.entries.find((e) => e.relative_path === btn.dataset.deleteEntry);
      if (entry) handlers.onDeleteEntry(entry);
    });
  });
}
