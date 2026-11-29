import type {
  ConflictDetail,
  ConflictResolution,
  GitCommitSummary,
  NoteDocument,
  SearchHit,
  VaultEntry,
} from '../types';
import { escapeHtml, renderMarkdownPreview } from '../utils/html';
import { formatBytes } from './dictaphone';

export type EditorTab = 'edit' | 'split' | 'preview' | 'history';

const AUDIO_EXTENSIONS = ['.webm', '.m4a', '.mp3', '.wav', '.ogg', '.opus', '.aac', '.flac'];

export function isAudioPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return AUDIO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function extractLinkedAudioPath(markdownBody: string): string | null {
  const match = markdownBody.match(/`?(_recordings\/[^\s`)"'<>]+\.(?:webm|m4a|mp3|wav|ogg|opus|aac|flac))`?/i);
  return match ? match[1] : null;
}

export interface OpenVaultAudio {
  relativePath: string;
  absolutePath: string;
  mimeType: string;
  sizeBytes: number;
  previewUrl: string | null;
  loading: boolean;
  error: string | null;
}

export interface ExplorerViewState {
  currentDir: string | null;
  entries: VaultEntry[];
  searchText: string;
  searchHits: SearchHit[] | null;
  openNote: NoteDocument | null;
  openAudio: OpenVaultAudio | null;
  linkedAudio: OpenVaultAudio | null;
  editorTab: EditorTab;
  fileHistory: GitCommitSummary[];
  selectedDiff: { oid: string; patch: string } | null;
  creatingKind: 'dir' | 'note' | null;
  movingEntry: VaultEntry | null;
  conflicts: ConflictDetail[];
  activeConflict: ConflictDetail | null;
  aiMergedDraft: string | null;
  mergingConflict: boolean;
  isDesktop: boolean;
}

export interface ExplorerHandlers {
  onNavigateDir: (relDir: string | null) => void;
  onSearch: (text: string) => void;
  onOpenNote: (relPath: string) => void;
  onOpenAudio: (relPath: string) => void;
  onCloseNote: () => void;
  onCloseAudio: () => void;
  onTranscribeAudio: (relPath: string) => void;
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
  onOpenVaultFolder: () => void;
  onSelectConflict: (conflict: ConflictDetail | null) => void;
  onAiMergeConflict: (conflictCopyPath: string) => void;
  onResolveConflict: (conflictCopyPath: string, resolution: ConflictResolution) => void;
}

function slugifyFilename(title: string): string {
  return (
    title
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'nouvelle-note'
  );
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

function renderLinkedAudioCard(audio: OpenVaultAudio): string {
  return `
    <div class="v2n-audio-banner">
      <div class="v2n-audio-banner__head">
        <div>
          <strong>Enregistrement audio associé</strong>
          <div class="v2n-muted">
            <code>${escapeHtml(audio.relativePath)}</code>
            ${audio.sizeBytes > 0 ? ` · ${escapeHtml(formatBytes(audio.sizeBytes))}` : ''}
          </div>
        </div>
        <button
          type="button"
          class="v2n-icon-btn v2n-icon-btn--primary"
          data-transcribe-audio="${escapeHtml(audio.relativePath)}"
        >
          <ds-icon type="arrows-cw"></ds-icon>
          <span>Retranscrire avec l'IA</span>
        </button>
      </div>
      ${
        audio.loading
          ? '<p class="v2n-muted">Chargement du lecteur audio…</p>'
          : audio.error
            ? `<ds-alert type="warning" heading="Audio introuvable">${escapeHtml(audio.error)}</ds-alert>`
            : audio.previewUrl
              ? `<audio class="v2n-audio-player" controls src="${escapeHtml(audio.previewUrl)}"></audio>`
              : '<p class="v2n-muted">Aperçu audio indisponible dans ce navigateur.</p>'
      }
    </div>
  `;
}

function renderAudioViewer(state: ExplorerViewState): string {
  const audio = state.openAudio!;
  const filename = audio.relativePath.split('/').pop() ?? audio.relativePath;
  return `
    <section class="v2n-card v2n-stack">
      <div class="v2n-editor-topbar">
        <button id="v2n-close-audio" type="button" class="v2n-icon-btn">
          <ds-icon type="left"></ds-icon>
          <span>Retour</span>
        </button>
        <code class="v2n-muted">${escapeHtml(audio.relativePath)}</code>
      </div>

      <div class="v2n-list-header">
        <div>
          <h2 class="v2n-h2">${escapeHtml(filename)}</h2>
          <div class="v2n-meta-row v2n-meta-row--left">
            <ds-badge type="info">Audio</ds-badge>
            ${audio.mimeType ? `<ds-badge type="neutral">${escapeHtml(audio.mimeType)}</ds-badge>` : ''}
            ${audio.sizeBytes > 0 ? `<ds-badge type="neutral">${escapeHtml(formatBytes(audio.sizeBytes))}</ds-badge>` : ''}
          </div>
        </div>
        <div class="v2n-actions-row">
          <button
            type="button"
            class="v2n-icon-btn v2n-icon-btn--primary"
            data-transcribe-audio="${escapeHtml(audio.relativePath)}"
            ${audio.loading ? 'disabled' : ''}
          >
            <ds-icon type="arrows-cw"></ds-icon>
            <span>Transcrire &amp; nettoyer avec l'IA</span>
          </button>
          <button
            id="v2n-delete-open-audio"
            type="button"
            class="v2n-icon-btn v2n-icon-btn--danger"
          >
            <ds-icon type="trash"></ds-icon>
            <span>Supprimer</span>
          </button>
        </div>
      </div>

      ${
        audio.loading
          ? '<ds-loader label="Chargement de l’enregistrement audio…" show-label></ds-loader>'
          : audio.error
            ? `<ds-alert type="error" heading="Lecture impossible">${escapeHtml(audio.error)}</ds-alert>`
            : audio.previewUrl
              ? `<audio class="v2n-audio-player" controls src="${escapeHtml(audio.previewUrl)}"></audio>`
              : '<p class="v2n-muted">Fichier audio vide ou non lisible.</p>'
      }
    </section>
  `;
}

function renderConflictResolver(state: ExplorerViewState): string {
  const conflict = state.activeConflict!;
  return `
    <section class="v2n-card v2n-stack">
      <div class="v2n-editor-topbar">
        <button id="v2n-close-conflict" type="button" class="v2n-icon-btn">
          <ds-icon type="left"></ds-icon>
          <span>Retour</span>
        </button>
        <strong>Résolution de conflit : <code>${escapeHtml(conflict.relative_path)}</code></strong>
      </div>

      <div class="v2n-split-pane">
        <div class="v2n-subform">
          <strong>Version locale (cet appareil)</strong>
          <pre class="v2n-md-code"><code>${escapeHtml(conflict.local_content)}</code></pre>
        </div>
        <div class="v2n-subform">
          <strong>Version distante (${escapeHtml(conflict.conflict_copy_path)})</strong>
          <pre class="v2n-md-code"><code>${escapeHtml(conflict.remote_content)}</code></pre>
        </div>
      </div>

      <div class="v2n-actions-row">
        <button id="v2n-conflict-keep-local" type="button" class="v2n-icon-btn">
          <span>Garder local</span>
        </button>
        <button id="v2n-conflict-keep-remote" type="button" class="v2n-icon-btn">
          <span>Garder distant</span>
        </button>
        <button id="v2n-conflict-ai-merge" type="button" class="v2n-icon-btn v2n-icon-btn--primary" ${state.mergingConflict ? 'disabled' : ''}>
          <ds-icon type="arrows-cw"></ds-icon>
          <span>${state.mergingConflict ? 'Fusion IA…' : 'Fusionner avec FreeLLMAPI'}</span>
        </button>
      </div>

      ${
        state.aiMergedDraft !== null
          ? `
            <form id="v2n-conflict-merge-form" class="v2n-stack">
              <ds-field label="Proposition de fusion (éditable avant validation)">
                <textarea name="merged_markdown" rows="10">${escapeHtml(state.aiMergedDraft)}</textarea>
              </ds-field>
              <div class="v2n-actions-row">
                <button type="submit" class="v2n-icon-btn v2n-icon-btn--primary">
                  <ds-icon type="ok"></ds-icon>
                  <span>Appliquer la fusion &amp; committer</span>
                </button>
              </div>
            </form>
          `
          : ''
      }
    </section>
  `;
}

function renderNoteEditor(state: ExplorerViewState): string {
  const note = state.openNote!;
  const title =
    note.frontmatter?.title ??
    note.relative_path.split('/').pop()?.replace(/\.md$/, '') ??
    'Note';
  const theme = note.frontmatter?.theme ?? '';
  const tags = note.frontmatter?.tags.join(', ') ?? '';
  const isEditOrSplit = state.editorTab === 'edit' || state.editorTab === 'split';

  return `
    <section class="v2n-card v2n-stack">
      <div class="v2n-editor-topbar">
        <button id="v2n-close-note" type="button" class="v2n-icon-btn">
          <ds-icon type="left"></ds-icon>
          <span>Retour</span>
        </button>
        <code class="v2n-muted">${escapeHtml(note.relative_path)}</code>
      </div>

      ${state.linkedAudio ? renderLinkedAudioCard(state.linkedAudio) : ''}

      <div class="v2n-seg-tabs" role="tablist" aria-label="Mode d'affichage de la note">
        <button type="button" role="tab" class="v2n-icon-btn ${state.editorTab === 'edit' ? 'v2n-icon-btn--primary' : ''}" data-editor-tab="edit">
          <ds-icon type="pencil"></ds-icon><span>Éditer</span>
        </button>
        <button type="button" role="tab" class="v2n-icon-btn v2n-desktop-only ${state.editorTab === 'split' ? 'v2n-icon-btn--primary' : ''}" data-editor-tab="split">
          <ds-icon type="docs"></ds-icon><span>Split Desktop</span>
        </button>
        <button type="button" role="tab" class="v2n-icon-btn ${state.editorTab === 'preview' ? 'v2n-icon-btn--primary' : ''}" data-editor-tab="preview">
          <ds-icon type="eye"></ds-icon><span>Aperçu</span>
        </button>
        <button type="button" role="tab" class="v2n-icon-btn ${state.editorTab === 'history' ? 'v2n-icon-btn--primary' : ''}" data-editor-tab="history">
          <ds-icon type="ccw"></ds-icon><span>Historique Git (${state.fileHistory.length})</span>
        </button>
      </div>

      ${
        isEditOrSplit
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
                <input type="text" name="tags" value="${escapeHtml(tags)}" placeholder="travail, idee" />
              </ds-field>

              <div class="v2n-md-toolbar" aria-label="Mise en forme Markdown">
                <button type="button" class="v2n-chip" data-md-insert="\n## Section\n">H2</button>
                <button type="button" class="v2n-chip" data-md-insert="\n- ">Liste</button>
                <button type="button" class="v2n-chip" data-md-insert="\n- [ ] ">Tâche</button>
                <button type="button" class="v2n-chip" data-md-insert="**texte**">Gras</button>
                <button type="button" class="v2n-chip" data-md-insert="\`code\`">Code</button>
                <span class="v2n-muted v2n-desktop-only">Raccourci : Ctrl+S pour enregistrer</span>
              </div>

              <div class="${state.editorTab === 'split' ? 'v2n-split-pane' : ''}">
                <ds-field label="Contenu Markdown">
                  <textarea id="v2n-note-body" name="body" rows="14">${escapeHtml(note.body)}</textarea>
                </ds-field>
                ${
                  state.editorTab === 'split'
                    ? `<article id="v2n-split-live-preview" class="v2n-md-preview v2n-subform">${renderMarkdownPreview(note.body)}</article>`
                    : ''
                }
              </div>

              <div class="v2n-actions-row">
                <button type="submit" class="v2n-icon-btn v2n-icon-btn--primary">
                  <ds-icon type="ok"></ds-icon>
                  <span>Enregistrer &amp; committer</span>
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
  if (state.activeConflict) {
    return renderConflictResolver(state);
  }
  if (state.openAudio) {
    return renderAudioViewer(state);
  }
  if (state.openNote) {
    return renderNoteEditor(state);
  }

  return `
    ${
      state.conflicts.length > 0
        ? `
          <section class="v2n-card v2n-stack">
            <ds-alert type="warning" heading="${state.conflicts.length} conflit(s) de synchronisation à résoudre">
              Des modifications concurrentes entre appareils ont été préservées sans perte de données.
            </ds-alert>
            ${state.conflicts
              .map(
                (c) => `
                  <div class="v2n-entry-row">
                    <div>
                      <strong>${escapeHtml(c.relative_path)}</strong>
                      <div class="v2n-muted">Copie distante : ${escapeHtml(c.conflict_copy_path)}</div>
                    </div>
                    <button type="button" class="v2n-icon-btn v2n-icon-btn--primary" data-open-conflict="${escapeHtml(c.conflict_copy_path)}">
                      Résoudre
                    </button>
                  </div>
                `,
              )
              .join('')}
          </section>
        `
        : ''
    }

    <section class="v2n-card v2n-stack">
      <div class="v2n-list-header">
        ${renderBreadcrumb(state.currentDir)}
        ${
          state.isDesktop
            ? `
              <button id="v2n-open-vault-folder" type="button" class="v2n-icon-btn">
                <ds-icon type="folder-open"></ds-icon>
                <span>Ouvrir dans l'Explorateur</span>
              </button>
            `
            : ''
        }
      </div>

      <form id="v2n-search-form" class="v2n-inline-form">
        <ds-field label="Rechercher dans le dépôt (Ctrl+K)">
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
          <span>Nouveau dossier / thème</span>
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
              <ds-field label="Nom du dossier / thème">
                <input name="dirName" type="text" placeholder="ex: Projets" required />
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
                <div class="v2n-grid-2">
                  <ds-field label="Titre de la note">
                    <input id="v2n-new-note-title" name="title" type="text" placeholder="ex: Idées projet" required />
                  </ds-field>
                  <ds-field label="Nom du fichier (.md)">
                    <input id="v2n-new-note-filename" name="filename" type="text" placeholder="idees-projet.md" required />
                  </ds-field>
                </div>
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
                .map((entry) => {
                  const audio = entry.kind !== 'directory' && isAudioPath(entry.relative_path);
                  const icon =
                    entry.kind === 'directory' ? 'folder' : audio ? 'play' : 'doc';
                  const openAttr =
                    entry.kind === 'directory'
                      ? `data-open-dir="${escapeHtml(entry.relative_path)}"`
                      : audio
                        ? `data-open-audio="${escapeHtml(entry.relative_path)}"`
                        : `data-open-note="${escapeHtml(entry.relative_path)}"`;
                  return `
                    <div class="v2n-entry-row">
                      <button type="button" class="v2n-entry-main" ${openAttr}>
                        <ds-icon type="${icon}"></ds-icon>
                        <span>${escapeHtml(entry.name)}</span>
                        ${audio ? '<ds-badge type="info">Audio</ds-badge>' : ''}
                      </button>
                      <div class="v2n-entry-actions">
                        ${
                          audio
                            ? `
                              <button
                                type="button"
                                class="v2n-icon-btn"
                                title="Transcrire avec l'IA"
                                aria-label="Transcrire ${escapeHtml(entry.name)} avec l'IA"
                                data-transcribe-audio="${escapeHtml(entry.relative_path)}"
                              >
                                <ds-icon type="arrows-cw"></ds-icon>
                              </button>
                            `
                            : ''
                        }
                        <button
                          type="button"
                          class="v2n-icon-btn"
                          title="Déplacer ou renommer"
                          aria-label="Déplacer ou renommer ${escapeHtml(entry.name)}"
                          data-move-entry="${escapeHtml(entry.relative_path)}"
                        >
                          <ds-icon type="pencil"></ds-icon>
                        </button>
                        <button
                          type="button"
                          class="v2n-icon-btn v2n-icon-btn--danger"
                          title="Supprimer"
                          aria-label="Supprimer ${escapeHtml(entry.name)}"
                          data-delete-entry="${escapeHtml(entry.relative_path)}"
                        >
                          <ds-icon type="trash"></ds-icon>
                        </button>
                      </div>
                    </div>
                  `;
                })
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
  container.querySelectorAll<HTMLButtonElement>('[data-transcribe-audio]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rel = btn.dataset.transcribeAudio;
      if (rel) handlers.onTranscribeAudio(rel);
    });
  });

  if (state.activeConflict) {
    const conflictPath = state.activeConflict.conflict_copy_path;
    container
      .querySelector<HTMLButtonElement>('#v2n-close-conflict')
      ?.addEventListener('click', () => handlers.onSelectConflict(null));
    container
      .querySelector<HTMLButtonElement>('#v2n-conflict-keep-local')
      ?.addEventListener('click', () =>
        handlers.onResolveConflict(conflictPath, { strategy: 'keep_local' }),
      );
    container
      .querySelector<HTMLButtonElement>('#v2n-conflict-keep-remote')
      ?.addEventListener('click', () =>
        handlers.onResolveConflict(conflictPath, { strategy: 'keep_remote' }),
      );
    container
      .querySelector<HTMLButtonElement>('#v2n-conflict-ai-merge')
      ?.addEventListener('click', () => handlers.onAiMergeConflict(conflictPath));
    container
      .querySelector<HTMLFormElement>('#v2n-conflict-merge-form')
      ?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.currentTarget as HTMLFormElement);
        const merged = String(fd.get('merged_markdown') ?? '');
        handlers.onResolveConflict(conflictPath, {
          strategy: 'replace_with_merged',
          merged_markdown: merged,
        });
      });
    return;
  }

  if (state.openAudio) {
    const relPath = state.openAudio.relativePath;
    container
      .querySelector<HTMLButtonElement>('#v2n-close-audio')
      ?.addEventListener('click', () => handlers.onCloseAudio());
    container
      .querySelector<HTMLButtonElement>('#v2n-delete-open-audio')
      ?.addEventListener('click', () =>
        handlers.onDeleteEntry({
          relative_path: relPath,
          name: relPath.split('/').pop() ?? relPath,
          kind: 'other_file',
        }),
      );
    return;
  }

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
    const livePreview = container.querySelector<HTMLElement>('#v2n-split-live-preview');
    textarea?.addEventListener('input', () => {
      if (livePreview) {
        livePreview.innerHTML = renderMarkdownPreview(textarea.value);
      }
    });

    container.querySelectorAll<HTMLButtonElement>('[data-md-insert]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!textarea) return;
        const snippet = btn.dataset.mdInsert ?? '';
        const start = textarea.selectionStart ?? textarea.value.length;
        const end = textarea.selectionEnd ?? textarea.value.length;
        textarea.value = textarea.value.slice(0, start) + snippet + textarea.value.slice(end);
        if (livePreview) livePreview.innerHTML = renderMarkdownPreview(textarea.value);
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

  container
    .querySelector<HTMLButtonElement>('#v2n-open-vault-folder')
    ?.addEventListener('click', () => handlers.onOpenVaultFolder());

  container.querySelectorAll<HTMLButtonElement>('[data-open-conflict]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const found = state.conflicts.find((c) => c.conflict_copy_path === btn.dataset.openConflict);
      if (found) handlers.onSelectConflict(found);
    });
  });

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

  // Auto-remplissage du nom de fichier .md depuis le titre
  const titleField = container.querySelector<HTMLInputElement>('#v2n-new-note-title');
  const fileField = container.querySelector<HTMLInputElement>('#v2n-new-note-filename');
  let filenameManuallyEdited = false;
  fileField?.addEventListener('input', () => {
    filenameManuallyEdited = fileField.value.trim().length > 0;
  });
  titleField?.addEventListener('input', () => {
    if (!filenameManuallyEdited && fileField) {
      const val = titleField.value.trim();
      fileField.value = val ? `${slugifyFilename(val)}.md` : '';
    }
  });

  container
    .querySelector<HTMLFormElement>('#v2n-create-note-form')
    ?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.currentTarget as HTMLFormElement);
      const title = String(fd.get('title') ?? '').trim();
      let filename = String(fd.get('filename') ?? '').trim();
      if (!filename && title) {
        filename = `${slugifyFilename(title)}.md`;
      }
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

  container.querySelectorAll<HTMLButtonElement>('[data-open-audio]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rel = btn.dataset.openAudio;
      if (rel) handlers.onOpenAudio(rel);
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
