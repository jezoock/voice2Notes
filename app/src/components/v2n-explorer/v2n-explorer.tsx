import { Component, Method, State, h } from '@stencil/core';
import { base64ToObjectUrl } from '../../services/audio-recorder';
import {
  openVaultInExplorer,
  syncAiMergeConflict,
  syncListConflicts,
  syncResolveConflict,
  vaultCommitDiff,
  vaultCreateDir,
  vaultCreateNote,
  vaultDeleteEntry,
  vaultFileHistory,
  vaultListDir,
  vaultReadAudioFile,
  vaultReadNote,
  vaultRenameOrMove,
  vaultRestoreNote,
  vaultSearch,
  vaultUpdateNote,
} from '../../services/tauri-bridge';
import {
  confirmAction,
  consumePendingNoteToOpen,
  isDesktopPlatform,
  openAudioInDictaphone,
  refreshThemes,
  setConflictsState,
  showToast,
  subscribeStore,
} from '../../state/app-store';
import type {
  ConflictDetail,
  ConflictResolution,
  GitCommitSummary,
  NoteDocument,
  SearchHit,
  VaultEntry,
} from '../../types';
import { renderMarkdownPreview } from '../../utils/html';
import { formatBytes } from '../../utils/format';

type EditorTab = 'edit' | 'split' | 'preview' | 'history';

const AUDIO_EXTENSIONS = ['.webm', '.m4a', '.mp3', '.wav', '.ogg', '.opus', '.aac', '.flac'];

function isAudioPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return AUDIO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function extractLinkedAudioPath(body: string): string | null {
  const match = body.match(
    /`?(_recordings\/[^\s`)"'<>]+\.(?:webm|m4a|mp3|wav|ogg|opus|aac|flac))`?/i,
  );
  return match ? match[1] : null;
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

interface OpenVaultAudio {
  relativePath: string;
  absolutePath: string;
  mimeType: string;
  sizeBytes: number;
  previewUrl: string | null;
  loading: boolean;
  error: string | null;
}

@Component({
  tag: 'v2n-explorer',
  shadow: false,
})
export class V2nExplorer {
  @State() currentDir: string | null = null;
  @State() entries: VaultEntry[] = [];
  @State() conflicts: ConflictDetail[] = [];
  @State() searchText = '';
  @State() searchHits: SearchHit[] | null = null;

  @State() openNote: NoteDocument | null = null;
  @State() editTitle = '';
  @State() editTheme = '';
  @State() editTags = '';
  @State() editBody = '';
  @State() editorTab: EditorTab = 'edit';
  @State() fileHistory: GitCommitSummary[] = [];
  @State() selectedDiff: { oid: string; patch: string } | null = null;

  @State() openAudio: OpenVaultAudio | null = null;
  @State() linkedAudio: OpenVaultAudio | null = null;

  @State() creatingKind: 'dir' | 'note' | null = null;
  @State() newDirName = '';
  @State() newNoteTitle = '';
  @State() newNoteFilename = '';
  @State() filenameManuallyEdited = false;

  @State() movingEntry: VaultEntry | null = null;
  @State() moveTargetPath = '';

  @State() activeConflict: ConflictDetail | null = null;
  @State() aiMergedDraft: string | null = null;
  @State() mergingConflict = false;

  private textareaEl?: HTMLTextAreaElement;
  private searchInputEl?: HTMLInputElement;
  private unsubscribe?: () => void;
  private lastRefreshToken = -1;

  private onFocusSearch = () => {
    this.openNote = null;
    this.clearOpenAudio();
    this.clearLinkedAudio();
    setTimeout(() => this.searchInputEl?.focus(), 40);
  };

  connectedCallback(): void {
    void this.loadDir(null);
    this.unsubscribe = subscribeStore((s) => {
      const pendingNote = consumePendingNoteToOpen();
      if (pendingNote) {
        void this.handleOpenNote(pendingNote);
      } else if (s.lastVaultRefreshToken !== this.lastRefreshToken) {
        this.lastRefreshToken = s.lastVaultRefreshToken;
        if (!this.openNote && !this.openAudio) {
          void this.loadDir(this.currentDir);
        }
      }
    });
    window.addEventListener('v2n:focus-search', this.onFocusSearch);
  }

  disconnectedCallback(): void {
    this.unsubscribe?.();
    this.clearOpenAudio();
    this.clearLinkedAudio();
    window.removeEventListener('v2n:focus-search', this.onFocusSearch);
  }

  private revokeUrl(url: string | null | undefined): void {
    if (!url) return;
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore
    }
  }

  private clearOpenAudio(): void {
    this.revokeUrl(this.openAudio?.previewUrl);
    this.openAudio = null;
  }

  private clearLinkedAudio(): void {
    this.revokeUrl(this.linkedAudio?.previewUrl);
    this.linkedAudio = null;
  }

  private async loadDir(relDir: string | null): Promise<void> {
    this.currentDir = relDir;
    this.searchHits = null;
    this.creatingKind = null;
    this.movingEntry = null;
    try {
      const [entries, conflicts] = await Promise.all([vaultListDir(relDir), syncListConflicts()]);
      this.entries = entries;
      this.conflicts = conflicts;
      setConflictsState(conflicts);
    } catch (err) {
      showToast(`Erreur explorateur : ${String(err)}`, 'error');
      this.entries = [];
    }
  }

  private async handleOpenNote(relPath: string): Promise<void> {
    try {
      const [doc, history] = await Promise.all([
        vaultReadNote(relPath),
        vaultFileHistory(relPath, 20),
      ]);
      this.clearOpenAudio();
      this.clearLinkedAudio();
      this.openNote = doc;
      this.editTitle =
        doc.frontmatter?.title ??
        doc.relative_path.split('/').pop()?.replace(/\.md$/, '') ??
        'Note';
      this.editTheme = doc.frontmatter?.theme ?? '';
      this.editTags = doc.frontmatter?.tags.join(', ') ?? '';
      this.editBody = doc.body;
      this.fileHistory = history;
      this.editorTab = window.innerWidth >= 960 ? 'split' : 'edit';
      this.selectedDiff = null;
      this.activeConflict = null;

      const linkedRel = extractLinkedAudioPath(doc.body);
      if (linkedRel) void this.loadAudioInto(linkedRel, 'linked');
    } catch (err) {
      showToast(`Impossible d'ouvrir : ${String(err)}`, 'error');
    }
  }

  private async loadAudioInto(relPath: string, target: 'open' | 'linked'): Promise<void> {
    const initial: OpenVaultAudio = {
      relativePath: relPath,
      absolutePath: '',
      mimeType: '',
      sizeBytes: 0,
      previewUrl: null,
      loading: true,
      error: null,
    };
    if (target === 'open') {
      this.clearOpenAudio();
      this.clearLinkedAudio();
      this.openNote = null;
      this.activeConflict = null;
      this.openAudio = initial;
    } else {
      this.clearLinkedAudio();
      this.linkedAudio = initial;
    }

    try {
      const data = await vaultReadAudioFile(relPath);
      const previewUrl = base64ToObjectUrl(data.base64, data.mime_type);
      const loaded: OpenVaultAudio = {
        relativePath: data.relative_path,
        absolutePath: data.absolute_path,
        mimeType: data.mime_type,
        sizeBytes: data.size_bytes,
        previewUrl,
        loading: false,
        error: null,
      };
      if (target === 'open' && this.openAudio?.relativePath === relPath) {
        this.openAudio = loaded;
      } else if (target === 'linked' && this.linkedAudio?.relativePath === relPath) {
        this.linkedAudio = loaded;
      } else {
        this.revokeUrl(previewUrl);
      }
    } catch (err) {
      const failed: OpenVaultAudio = {
        ...initial,
        loading: false,
        error: String(err),
      };
      if (target === 'open') this.openAudio = failed;
      else this.linkedAudio = failed;
    }
  }

  private async handleTranscribeAudio(relPath: string): Promise<void> {
    try {
      const data = await vaultReadAudioFile(relPath);
      const previewUrl = base64ToObjectUrl(data.base64, data.mime_type);
      openAudioInDictaphone({
        relativePath: data.relative_path,
        absolutePath: data.absolute_path,
        mimeType: data.mime_type,
        sizeBytes: data.size_bytes,
        previewUrl,
      });
    } catch (err) {
      showToast(`Impossible de charger l'audio : ${String(err)}`, 'error');
    }
  }

  private async handleSaveNote(ev?: Event): Promise<void> {
    ev?.preventDefault();
    if (!this.openNote) return;
    const relPath = this.openNote.relative_path;
    const now = new Date().toISOString();
    const tags = this.editTags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const fm = this.openNote.frontmatter
      ? {
          ...this.openNote.frontmatter,
          title: this.editTitle.trim() || 'Note',
          theme: this.editTheme.trim() || null,
          tags,
          updated_at: now,
        }
      : {
          id: crypto.randomUUID(),
          title: this.editTitle.trim() || 'Note',
          theme: this.editTheme.trim() || null,
          tags,
          created_at: now,
          updated_at: now,
          source: 'manual' as const,
        };
    try {
      await vaultUpdateNote(relPath, fm, this.editBody);
      this.openNote = await vaultReadNote(relPath);
      this.fileHistory = await vaultFileHistory(relPath, 20);
      showToast('Note enregistrée et committée', 'success');
    } catch (err) {
      showToast(`Erreur sauvegarde : ${String(err)}`, 'error');
    }
  }

  private async handleDeleteEntry(entry: VaultEntry): Promise<void> {
    const isDir = entry.kind === 'directory';
    const ok = await confirmAction({
      title: isDir ? `Supprimer le dossier « ${entry.name} » ?` : `Supprimer « ${entry.name} » ?`,
      message: isDir
        ? 'Le dossier et tout son contenu seront supprimés du dépôt (l’historique Git reste conservé).'
        : `Le fichier « ${entry.relative_path} » sera supprimé du dépôt (récupérable dans l’historique Git).`,
      confirmLabel: 'Supprimer',
      danger: true,
    });
    if (!ok) return;
    try {
      await vaultDeleteEntry(entry.relative_path);
      if (this.openAudio?.relativePath === entry.relative_path) this.clearOpenAudio();
      if (this.linkedAudio?.relativePath === entry.relative_path) this.clearLinkedAudio();
      if (this.openNote?.relative_path === entry.relative_path) {
        this.openNote = null;
        this.clearLinkedAudio();
      }
      await refreshThemes();
      await this.loadDir(this.currentDir);
      showToast(`Supprimé : ${entry.name}`, 'success');
    } catch (err) {
      showToast(`Erreur suppression : ${String(err)}`, 'error');
    }
  }

  private async handleRestoreCommit(oid: string): Promise<void> {
    if (!this.openNote) return;
    const relPath = this.openNote.relative_path;
    const ok = await confirmAction({
      title: 'Restaurer cette version ?',
      message: `La note « ${relPath} » reviendra à l'état du commit ${oid.slice(0, 7)}.`,
      confirmLabel: 'Restaurer',
    });
    if (!ok) return;
    try {
      await vaultRestoreNote(relPath, oid);
      await this.handleOpenNote(relPath);
      showToast('Version restaurée et committée', 'success');
    } catch (err) {
      showToast(`Erreur restauration : ${String(err)}`, 'error');
    }
  }

  private async handleResolveConflict(
    conflictPath: string,
    resolution: ConflictResolution,
  ): Promise<void> {
    try {
      await syncResolveConflict(conflictPath, resolution);
      this.activeConflict = null;
      this.aiMergedDraft = null;
      await this.loadDir(this.currentDir);
      showToast('Conflit résolu et committé', 'success');
    } catch (err) {
      showToast(`Erreur résolution : ${String(err)}`, 'error');
    }
  }

  private insertMarkdownSnippet(snippet: string): void {
    const ta = this.textareaEl;
    if (!ta) {
      this.editBody += snippet;
      return;
    }
    const start = ta.selectionStart ?? this.editBody.length;
    const end = ta.selectionEnd ?? this.editBody.length;
    this.editBody = this.editBody.slice(0, start) + snippet + this.editBody.slice(end);
    ta.focus();
  }

  // ==========================================================================
  // Actions invocables via <ds-trigger target="#v2n-explorer" action="...">
  // ==========================================================================

  @Method()
  async navigateDir(dir: string | null): Promise<void> {
    await this.loadDir(dir);
  }

  @Method()
  async openVaultOs(): Promise<void> {
    try {
      await openVaultInExplorer();
    } catch (err) {
      showToast(`Impossible d'ouvrir le dossier : ${String(err)}`, 'error');
    }
  }

  @Method()
  async runSearch(): Promise<void> {
    const q = this.searchText.trim();
    if (!q) {
      this.searchHits = null;
      return;
    }
    try {
      this.searchHits = await vaultSearch({ text: q, theme: null, tag: null, limit: 30 });
    } catch (err) {
      showToast(`Erreur recherche : ${String(err)}`, 'error');
    }
  }

  @Method()
  async clearSearch(): Promise<void> {
    this.searchText = '';
    this.searchHits = null;
  }

  @Method()
  async openCreateForm(kind: 'dir' | 'note'): Promise<void> {
    this.creatingKind = kind;
    this.movingEntry = null;
    if (kind === 'dir') {
      this.newDirName = '';
    } else {
      this.newNoteTitle = '';
      this.newNoteFilename = '';
      this.filenameManuallyEdited = false;
    }
  }

  @Method()
  async cancelCreate(): Promise<void> {
    this.creatingKind = null;
  }

  @Method()
  async createDir(): Promise<void> {
    const name = this.newDirName.trim();
    if (!name) return;
    const rel = this.currentDir ? `${this.currentDir}/${name}` : name;
    try {
      await vaultCreateDir(rel);
      await refreshThemes();
      await this.loadDir(this.currentDir);
      showToast(`Dossier « ${name} » créé`, 'success');
    } catch (err) {
      showToast(`Erreur création dossier : ${String(err)}`, 'error');
    }
  }

  @Method()
  async createNote(): Promise<void> {
    const title = this.newNoteTitle.trim();
    if (!title) return;
    let filename = this.newNoteFilename.trim() || `${slugifyFilename(title)}.md`;
    if (!filename.toLowerCase().endsWith('.md')) filename += '.md';
    const rel = this.currentDir ? `${this.currentDir}/${filename}` : filename;
    const theme = this.currentDir?.split('/')[0] ?? null;
    try {
      await vaultCreateNote(rel, title, theme, [], `# ${title}\n\n`);
      await this.loadDir(this.currentDir);
      await this.handleOpenNote(rel);
      showToast(`Note « ${title} » créée`, 'success');
    } catch (err) {
      showToast(`Erreur création note : ${String(err)}`, 'error');
    }
  }

  @Method()
  async openEntry(relPath: string): Promise<void> {
    const entry = this.entries.find((e) => e.relative_path === relPath);
    if (entry?.kind === 'directory') {
      await this.loadDir(entry.relative_path);
    } else if (isAudioPath(relPath)) {
      await this.loadAudioInto(relPath, 'open');
    } else {
      await this.handleOpenNote(relPath);
    }
  }

  @Method()
  async openNoteByPath(relPath: string): Promise<void> {
    await this.handleOpenNote(relPath);
  }

  @Method()
  async transcribeAudio(relPath: string): Promise<void> {
    await this.handleTranscribeAudio(relPath);
  }

  @Method()
  async startMove(relPath: string): Promise<void> {
    const entry = this.entries.find((e) => e.relative_path === relPath);
    if (!entry) return;
    this.movingEntry = entry;
    this.moveTargetPath = entry.relative_path;
    this.creatingKind = null;
  }

  @Method()
  async cancelMove(): Promise<void> {
    this.movingEntry = null;
  }

  @Method()
  async submitMove(): Promise<void> {
    const toRel = this.moveTargetPath.trim();
    if (!this.movingEntry || !toRel || toRel === this.movingEntry.relative_path) return;
    try {
      await vaultRenameOrMove(this.movingEntry.relative_path, toRel);
      await refreshThemes();
      await this.loadDir(this.currentDir);
      showToast(`Déplacé vers ${toRel}`, 'success');
    } catch (err) {
      showToast(`Erreur déplacement : ${String(err)}`, 'error');
    }
  }

  @Method()
  async deleteEntryByPath(relPath: string): Promise<void> {
    const entry = this.entries.find((e) => e.relative_path === relPath) ?? {
      relative_path: relPath,
      name: relPath.split('/').pop() ?? relPath,
      kind: 'other_file' as const,
    };
    await this.handleDeleteEntry(entry);
  }

  @Method()
  async closeNote(): Promise<void> {
    this.openNote = null;
    this.selectedDiff = null;
    this.clearLinkedAudio();
    await this.loadDir(this.currentDir);
  }

  @Method()
  async closeAudio(): Promise<void> {
    this.clearOpenAudio();
    await this.loadDir(this.currentDir);
  }

  @Method()
  async setEditorTab(tab: EditorTab): Promise<void> {
    this.editorTab = tab;
  }

  @Method()
  async insertMarkdown(kind: string): Promise<void> {
    const snippets: Record<string, string> = {
      h2: '\n## Section\n',
      list: '\n- ',
      task: '\n- [ ] ',
      bold: '**texte**',
      code: '`code`',
    };
    const snip = snippets[kind];
    if (snip) this.insertMarkdownSnippet(snip);
  }

  @Method()
  async saveNote(): Promise<void> {
    await this.handleSaveNote();
  }

  @Method()
  async showCommitDiff(oid: string): Promise<void> {
    try {
      const patch = await vaultCommitDiff(oid);
      this.selectedDiff = { oid, patch };
    } catch (err) {
      showToast(`Erreur diff : ${String(err)}`, 'error');
    }
  }

  @Method()
  async restoreCommit(oid: string): Promise<void> {
    await this.handleRestoreCommit(oid);
  }

  @Method()
  async openConflict(conflictCopyPath: string): Promise<void> {
    const c = this.conflicts.find((x) => x.conflict_copy_path === conflictCopyPath);
    if (!c) return;
    this.activeConflict = c;
    this.aiMergedDraft = null;
  }

  @Method()
  async closeConflict(): Promise<void> {
    this.activeConflict = null;
    this.aiMergedDraft = null;
  }

  @Method()
  async resolveActiveConflict(strategy: 'keep_local' | 'keep_remote' | 'merged'): Promise<void> {
    if (!this.activeConflict) return;
    const path = this.activeConflict.conflict_copy_path;
    if (strategy === 'merged') {
      await this.handleResolveConflict(path, {
        strategy: 'replace_with_merged',
        merged_markdown: this.aiMergedDraft ?? '',
      });
    } else {
      await this.handleResolveConflict(path, { strategy });
    }
  }

  @Method()
  async aiMergeActiveConflict(): Promise<void> {
    if (!this.activeConflict || this.mergingConflict) return;
    this.mergingConflict = true;
    try {
      this.aiMergedDraft = await syncAiMergeConflict(this.activeConflict.conflict_copy_path);
      showToast('Fusion IA prête à vérifier', 'success');
    } catch (err) {
      showToast(`Erreur fusion IA : ${String(err)}`, 'error');
    } finally {
      this.mergingConflict = false;
    }
  }

  private renderAudioBanner(audio: OpenVaultAudio) {
    return (
      <div class="v2n-audio-banner">
        <div class="v2n-list-header">
          <div>
            <strong>Enregistrement audio associé</strong>
            <div class="v2n-muted">
              <code>{audio.relativePath}</code>
              {audio.sizeBytes > 0 ? ` · ${formatBytes(audio.sizeBytes)}` : ''}
            </div>
          </div>
          <ds-trigger
            target="#v2n-explorer"
            action={`transcribeAudio:${JSON.stringify([audio.relativePath])}`}
            type="button"
            mods="sm,stl-1"
          >
            <ds-icon type="arrows-cw"></ds-icon>
            <span>Retranscrire avec l'IA</span>
          </ds-trigger>
        </div>
        {audio.loading ? (
          <p class="v2n-muted">Chargement du lecteur audio…</p>
        ) : audio.error ? (
          <ds-alert dismissible type="warning" heading="Audio introuvable">
            {audio.error}
          </ds-alert>
        ) : audio.previewUrl ? (
          <audio class="v2n-audio-player" controls src={audio.previewUrl}></audio>
        ) : (
          <p class="v2n-muted">Aperçu audio indisponible.</p>
        )}
      </div>
    );
  }

  private renderConflictView(conflict: ConflictDetail) {
    return (
      <ds-block section class="v2n-card" label="Résolution de conflit">
        <div class="v2n-stack">
          <div class="v2n-editor-topbar">
            <ds-trigger
              target="#v2n-explorer"
              action="closeConflict"
              type="button"
              mods="sm,stl-2"
            >
              <ds-icon type="left"></ds-icon>
              <span>Retour</span>
            </ds-trigger>
            <strong>
              Conflit : <code>{conflict.relative_path}</code>
            </strong>
          </div>

          <div class="v2n-split-pane">
            <div class="v2n-subform">
              <strong>Version locale</strong>
              <pre class="v2n-md-code">
                <code>{conflict.local_content}</code>
              </pre>
            </div>
            <div class="v2n-subform">
              <strong>Version distante ({conflict.conflict_copy_path})</strong>
              <pre class="v2n-md-code">
                <code>{conflict.remote_content}</code>
              </pre>
            </div>
          </div>

          <div class="v2n-actions-row">
            <ds-trigger
              target="#v2n-explorer"
              action='resolveActiveConflict:["keep_local"]'
              type="button"
              mods="sm,stl-2"
            >
              <span>Garder local</span>
            </ds-trigger>
            <ds-trigger
              target="#v2n-explorer"
              action='resolveActiveConflict:["keep_remote"]'
              type="button"
              mods="sm,stl-2"
            >
              <span>Garder distant</span>
            </ds-trigger>
            <ds-trigger
              target="#v2n-explorer"
              action="aiMergeActiveConflict"
              type="button"
              mods="sm,stl-1"
              disabled={this.mergingConflict}
            >
              <ds-icon type="arrows-cw"></ds-icon>
              <span>{this.mergingConflict ? 'Fusion IA…' : 'Fusionner avec l’IA'}</span>
            </ds-trigger>
          </div>

          {this.aiMergedDraft !== null && (
            <form
              class="v2n-stack"
              onSubmit={(ev) => {
                ev.preventDefault();
                void this.resolveActiveConflict('merged');
              }}
            >
              <ds-field label="Proposition de fusion (éditable)">
                <textarea
                  rows={10}
                  value={this.aiMergedDraft}
                  onInput={(ev) => {
                    this.aiMergedDraft = (ev.target as HTMLTextAreaElement).value;
                  }}
                ></textarea>
              </ds-field>
              <div class="v2n-actions-row">
                <ds-trigger
                  target="#v2n-explorer"
                  action='resolveActiveConflict:["merged"]'
                  type="button"
                  mods="sm,stl-1"
                >
                  <ds-icon type="ok"></ds-icon>
                  <span>Appliquer la fusion &amp; committer</span>
                </ds-trigger>
              </div>
            </form>
          )}
        </div>
      </ds-block>
    );
  }

  private renderAudioView(audio: OpenVaultAudio) {
    const filename = audio.relativePath.split('/').pop() ?? audio.relativePath;
    return (
      <ds-block section class="v2n-card" label="Lecteur audio">
        <div class="v2n-stack">
          <div class="v2n-editor-topbar">
            <ds-trigger target="#v2n-explorer" action="closeAudio" type="button" mods="sm,stl-2">
              <ds-icon type="left"></ds-icon>
              <span>Retour</span>
            </ds-trigger>
            <code class="v2n-muted">{audio.relativePath}</code>
          </div>

          <div class="v2n-list-header">
            <div>
              <ds-title block>
                <h2>{filename}</h2>
              </ds-title>
              <div class="v2n-meta-row">
                <ds-badge type="info">Audio</ds-badge>
                {audio.mimeType && <ds-badge type="neutral">{audio.mimeType}</ds-badge>}
                {audio.sizeBytes > 0 && (
                  <ds-badge type="neutral">{formatBytes(audio.sizeBytes)}</ds-badge>
                )}
              </div>
            </div>
            <div class="v2n-actions-row">
              <ds-trigger
                target="#v2n-explorer"
                action={`transcribeAudio:${JSON.stringify([audio.relativePath])}`}
                type="button"
                mods="sm,stl-1"
                disabled={audio.loading}
              >
                <ds-icon type="arrows-cw"></ds-icon>
                <span>Transcrire &amp; nettoyer avec l'IA</span>
              </ds-trigger>
              <ds-trigger
                target="#v2n-explorer"
                action={`deleteEntryByPath:${JSON.stringify([audio.relativePath])}`}
                type="button"
                mods="sm,stl-1,danger"
              >
                <ds-icon type="trash"></ds-icon>
                <span>Supprimer</span>
              </ds-trigger>
            </div>
          </div>

          {audio.loading ? (
            <ds-loader label="Chargement de l’enregistrement audio…" show-label></ds-loader>
          ) : audio.error ? (
            <ds-alert dismissible type="error" heading="Lecture impossible">
              {audio.error}
            </ds-alert>
          ) : audio.previewUrl ? (
            <audio class="v2n-audio-player" controls src={audio.previewUrl}></audio>
          ) : (
            <p class="v2n-muted">Fichier audio vide ou non lisible.</p>
          )}
        </div>
      </ds-block>
    );
  }

  private renderNoteView(note: NoteDocument) {
    const isEditOrSplit = this.editorTab === 'edit' || this.editorTab === 'split';
    return (
      <ds-block section class="v2n-card" label="Éditeur de note">
        <div class="v2n-stack">
          <div class="v2n-editor-topbar">
            <ds-trigger target="#v2n-explorer" action="closeNote" type="button" mods="sm,stl-2">
              <ds-icon type="left"></ds-icon>
              <span>Retour</span>
            </ds-trigger>
            <code class="v2n-muted">{note.relative_path}</code>
          </div>

          {this.linkedAudio && this.renderAudioBanner(this.linkedAudio)}

          <div class="v2n-actions-row" role="tablist" aria-label="Mode d'affichage">
            {(
              [
                ['edit', 'pencil', 'Éditer', false],
                ['split', 'docs', 'Split Desktop', true],
                ['preview', 'eye', 'Aperçu', false],
                ['history', 'ccw', `Historique Git (${this.fileHistory.length})`, false],
              ] as Array<[EditorTab, string, string, boolean]>
            ).map(([tab, icon, label, desktopOnly]) => (
              <ds-trigger
                key={tab}
                target="#v2n-explorer"
                action={`setEditorTab:${JSON.stringify([tab])}`}
                type="button"
                mods={this.editorTab === tab ? 'sm,stl-1' : 'sm,stl-3'}
                class={desktopOnly ? 'v2n-desktop-only' : undefined}
              >
                <ds-icon type={icon}></ds-icon>
                <span>{label}</span>
              </ds-trigger>
            ))}
          </div>

          {isEditOrSplit ? (
            <form
              id="v2n-note-editor-form"
              class="v2n-stack"
              onSubmit={(ev) => void this.handleSaveNote(ev)}
            >
              <div class="v2n-grid-2">
                <ds-field label="Titre">
                  <input
                    type="text"
                    value={this.editTitle}
                    required
                    onInput={(ev) => (this.editTitle = (ev.target as HTMLInputElement).value)}
                  />
                </ds-field>
                <ds-field label="Thème">
                  <input
                    type="text"
                    value={this.editTheme}
                    placeholder="ex: Theme-A"
                    onInput={(ev) => (this.editTheme = (ev.target as HTMLInputElement).value)}
                  />
                </ds-field>
              </div>
              <ds-field label="Tags (séparés par des virgules)">
                <input
                  type="text"
                  value={this.editTags}
                  placeholder="travail, idee"
                  onInput={(ev) => (this.editTags = (ev.target as HTMLInputElement).value)}
                />
              </ds-field>

              <div class="v2n-md-toolbar">
                {(
                  [
                    ['H2', 'h2'],
                    ['Liste', 'list'],
                    ['Tâche', 'task'],
                    ['Gras', 'bold'],
                    ['Code', 'code'],
                  ] as Array<[string, string]>
                ).map(([lbl, kind]) => (
                  <ds-trigger
                    key={kind}
                    target="#v2n-explorer"
                    action={`insertMarkdown:${JSON.stringify([kind])}`}
                    type="control"
                    class="v2n-chip"
                  >
                    {lbl}
                  </ds-trigger>
                ))}
                <span class="v2n-muted v2n-desktop-only">Ctrl+S pour enregistrer</span>
              </div>

              <div class={this.editorTab === 'split' ? 'v2n-split-pane' : ''}>
                <ds-field label="Contenu Markdown">
                  <textarea
                    rows={14}
                    ref={(el) => (this.textareaEl = el)}
                    value={this.editBody}
                    onInput={(ev) => (this.editBody = (ev.target as HTMLTextAreaElement).value)}
                  ></textarea>
                </ds-field>
                {this.editorTab === 'split' && (
                  <article
                    class="v2n-md-preview v2n-subform"
                    innerHTML={renderMarkdownPreview(this.editBody)}
                  ></article>
                )}
              </div>

              <div class="v2n-actions-row">
                <ds-trigger target="#v2n-explorer" action="saveNote" type="button" mods="sm,stl-1">
                  <ds-icon type="ok"></ds-icon>
                  <span>Enregistrer &amp; committer</span>
                </ds-trigger>
              </div>
            </form>
          ) : this.editorTab === 'preview' ? (
            <article
              class="v2n-md-preview"
              innerHTML={renderMarkdownPreview(this.editBody)}
            ></article>
          ) : (
            <div class="v2n-stack">
              {this.fileHistory.length === 0 ? (
                <p class="v2n-muted">Aucun commit enregistré pour ce fichier.</p>
              ) : (
                this.fileHistory.map((c) => (
                  <div class="v2n-commit-row" key={c.oid}>
                    <div>
                      <code>{c.short_oid}</code> <strong>{c.message}</strong>
                      <div class="v2n-muted">
                        {c.author} · {c.timestamp}
                      </div>
                    </div>
                    <div class="v2n-actions-row">
                      <ds-trigger
                        target="#v2n-explorer"
                        action={`showCommitDiff:${JSON.stringify([c.oid])}`}
                        type="button"
                        mods="xs,stl-2"
                      >
                        <span>Diff</span>
                      </ds-trigger>
                      <ds-trigger
                        target="#v2n-explorer"
                        action={`restoreCommit:${JSON.stringify([c.oid])}`}
                        type="button"
                        mods="xs,stl-3"
                      >
                        <span>Restaurer</span>
                      </ds-trigger>
                    </div>
                  </div>
                ))
              )}
              {this.selectedDiff && (
                <pre class="v2n-md-code">
                  <code>{this.selectedDiff.patch}</code>
                </pre>
              )}
            </div>
          )}
        </div>
      </ds-block>
    );
  }

  render() {
    if (this.activeConflict) return this.renderConflictView(this.activeConflict);
    if (this.openAudio) return this.renderAudioView(this.openAudio);
    if (this.openNote) return this.renderNoteView(this.openNote);

    const segments = this.currentDir ? this.currentDir.split('/').filter(Boolean) : [];
    const desktop = isDesktopPlatform();

    return (
      <div class="v2n-stack">
        {this.conflicts.length > 0 && (
          <ds-block section class="v2n-card" label="Conflits de synchronisation">
            <div class="v2n-stack">
              <ds-alert dismissible
                type="warning"
                heading={`${this.conflicts.length} conflit(s) de synchronisation à résoudre`}
              >
                Des modifications concurrentes entre appareils ont été préservées sans perte.
              </ds-alert>
              {this.conflicts.map((c) => (
                <div class="v2n-entry-row" key={c.conflict_copy_path}>
                  <div>
                    <strong>{c.relative_path}</strong>
                    <div class="v2n-muted">Copie distante : {c.conflict_copy_path}</div>
                  </div>
                  <ds-trigger
                    target="#v2n-explorer"
                    action={`openConflict:${JSON.stringify([c.conflict_copy_path])}`}
                    type="button"
                    mods="sm,stl-1"
                  >
                    <span>Résoudre</span>
                  </ds-trigger>
                </div>
              ))}
            </div>
          </ds-block>
        )}

        <ds-block section class="v2n-card" label="Navigation du dépôt">
          <div class="v2n-stack">
            <div class="v2n-list-header">
              <ds-breadcrumb label="Chemin dans le dépôt">
                <ol>
                  <li>
                    <ds-trigger
                      target="#v2n-explorer"
                      action="navigateDir:[null]"
                      type="link"
                    >
                      vault
                    </ds-trigger>
                  </li>
                  {segments.map((seg, idx) => {
                    const path = segments.slice(0, idx + 1).join('/');
                    const isLast = idx === segments.length - 1;
                    return (
                      <li key={path}>
                        {isLast ? (
                          <span aria-current="page">{seg}</span>
                        ) : (
                          <ds-trigger
                            target="#v2n-explorer"
                            action={`navigateDir:${JSON.stringify([path])}`}
                            type="link"
                          >
                            {seg}
                          </ds-trigger>
                        )}
                      </li>
                    );
                  })}
                </ol>
              </ds-breadcrumb>

              {desktop && (
                <ds-trigger
                  target="#v2n-explorer"
                  action="openVaultOs"
                  type="button"
                  mods="sm,stl-2"
                >
                  <ds-icon type="folder-open"></ds-icon>
                  <span>Ouvrir dans l'Explorateur</span>
                </ds-trigger>
              )}
            </div>

            <form
              class="v2n-inline-form"
              onSubmit={(ev) => {
                ev.preventDefault();
                void this.runSearch();
              }}
            >
              <ds-field label="Rechercher dans le dépôt (Ctrl+K)">
                <input
                  type="search"
                  ref={(el) => (this.searchInputEl = el)}
                  value={this.searchText}
                  placeholder="Mot-clé, titre ou tag…"
                  onInput={(ev) => (this.searchText = (ev.target as HTMLInputElement).value)}
                />
              </ds-field>
              <ds-trigger
                target="#v2n-explorer"
                action="runSearch"
                type="button"
                mods="sm,stl-2"
              >
                <ds-icon type="search"></ds-icon>
                <span>Chercher</span>
              </ds-trigger>
            </form>

            <div class="v2n-actions-row">
              <ds-trigger
                target="#v2n-explorer"
                action='openCreateForm:["dir"]'
                type="button"
                mods="sm,stl-2"
              >
                <ds-icon type="folder"></ds-icon>
                <span>Nouveau dossier / thème</span>
              </ds-trigger>
              <ds-trigger
                target="#v2n-explorer"
                action='openCreateForm:["note"]'
                type="button"
                mods="sm,stl-1"
              >
                <ds-icon type="plus"></ds-icon>
                <span>Nouvelle note</span>
              </ds-trigger>
            </div>

            {this.creatingKind === 'dir' && (
              <form
                class="v2n-subform"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  void this.createDir();
                }}
              >
                <ds-field label="Nom du dossier / thème">
                  <input
                    type="text"
                    value={this.newDirName}
                    placeholder="ex: Projets"
                    required
                    onInput={(ev) => (this.newDirName = (ev.target as HTMLInputElement).value)}
                  />
                </ds-field>
                <div class="v2n-actions-row">
                  <ds-trigger
                    target="#v2n-explorer"
                    action="createDir"
                    type="button"
                    mods="sm,stl-1"
                  >
                    <span>Créer</span>
                  </ds-trigger>
                  <ds-trigger
                    target="#v2n-explorer"
                    action="cancelCreate"
                    type="button"
                    mods="sm,stl-2"
                  >
                    <span>Annuler</span>
                  </ds-trigger>
                </div>
              </form>
            )}

            {this.creatingKind === 'note' && (
              <form
                class="v2n-subform"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  void this.createNote();
                }}
              >
                <div class="v2n-grid-2">
                  <ds-field label="Titre de la note">
                    <input
                      type="text"
                      value={this.newNoteTitle}
                      placeholder="ex: Idées projet"
                      required
                      onInput={(ev) => {
                        this.newNoteTitle = (ev.target as HTMLInputElement).value;
                        if (!this.filenameManuallyEdited) {
                          this.newNoteFilename = this.newNoteTitle.trim()
                            ? `${slugifyFilename(this.newNoteTitle)}.md`
                            : '';
                        }
                      }}
                    />
                  </ds-field>
                  <ds-field label="Nom du fichier (.md)">
                    <input
                      type="text"
                      value={this.newNoteFilename}
                      placeholder="idees-projet.md"
                      required
                      onInput={(ev) => {
                        this.newNoteFilename = (ev.target as HTMLInputElement).value;
                        this.filenameManuallyEdited = this.newNoteFilename.trim().length > 0;
                      }}
                    />
                  </ds-field>
                </div>
                <div class="v2n-actions-row">
                  <ds-trigger
                    target="#v2n-explorer"
                    action="createNote"
                    type="button"
                    mods="sm,stl-1"
                  >
                    <span>Créer</span>
                  </ds-trigger>
                  <ds-trigger
                    target="#v2n-explorer"
                    action="cancelCreate"
                    type="button"
                    mods="sm,stl-2"
                  >
                    <span>Annuler</span>
                  </ds-trigger>
                </div>
              </form>
            )}

            {this.movingEntry && (
              <form
                class="v2n-subform"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  void this.submitMove();
                }}
              >
                <ds-field label={`Nouveau chemin relatif pour « ${this.movingEntry.name} »`}>
                  <input
                    type="text"
                    value={this.moveTargetPath}
                    required
                    onInput={(ev) => (this.moveTargetPath = (ev.target as HTMLInputElement).value)}
                  />
                </ds-field>
                <div class="v2n-actions-row">
                  <ds-trigger
                    target="#v2n-explorer"
                    action="submitMove"
                    type="button"
                    mods="sm,stl-1"
                  >
                    <span>Déplacer / Renommer</span>
                  </ds-trigger>
                  <ds-trigger
                    target="#v2n-explorer"
                    action="cancelMove"
                    type="button"
                    mods="sm,stl-2"
                  >
                    <span>Annuler</span>
                  </ds-trigger>
                </div>
              </form>
            )}
          </div>
        </ds-block>

        <ds-block section class="v2n-card" label="Contenu du dossier">
          <div class="v2n-stack">
            {this.searchHits !== null ? (
              <div class="v2n-stack">
                <div class="v2n-list-header">
                  <strong>Résultats ({this.searchHits.length})</strong>
                  <ds-trigger
                    target="#v2n-explorer"
                    action="clearSearch"
                    type="control"
                    class="v2n-chip"
                  >
                    Effacer la recherche
                  </ds-trigger>
                </div>
                {this.searchHits.length === 0 ? (
                  <p class="v2n-muted">Aucune note trouvée.</p>
                ) : (
                  this.searchHits.map((hit) => (
                    <div class="v2n-entry-row" key={hit.relative_path}>
                      <ds-trigger
                        target="#v2n-explorer"
                        action={`openNoteByPath:${JSON.stringify([hit.relative_path])}`}
                        type="control"
                        class="v2n-entry-main"
                      >
                        <ds-icon type="doc"></ds-icon>
                        <div>
                          <strong>{hit.title}</strong>
                          <div class="v2n-muted">
                            {hit.relative_path} · {hit.snippet}
                          </div>
                        </div>
                      </ds-trigger>
                    </div>
                  ))
                )}
              </div>
            ) : this.entries.length === 0 ? (
              <p class="v2n-muted">Ce dossier est vide.</p>
            ) : (
              this.entries.map((entry) => {
                const audio = entry.kind !== 'directory' && isAudioPath(entry.relative_path);
                const icon = entry.kind === 'directory' ? 'folder' : audio ? 'play' : 'doc';
                return (
                  <div class="v2n-entry-row" key={entry.relative_path}>
                    <ds-trigger
                      target="#v2n-explorer"
                      action={`openEntry:${JSON.stringify([entry.relative_path])}`}
                      type="control"
                      class="v2n-entry-main"
                    >
                      <ds-icon type={icon}></ds-icon>
                      <span>{entry.name}</span>
                      {audio && <ds-badge type="info">Audio</ds-badge>}
                    </ds-trigger>
                    <div class="v2n-entry-actions">
                      {audio && (
                        <ds-trigger
                          target="#v2n-explorer"
                          action={`transcribeAudio:${JSON.stringify([entry.relative_path])}`}
                          type="button"
                          mods="xs,stl-2"
                          label={`Transcrire ${entry.name}`}
                        >
                          <ds-icon type="arrows-cw"></ds-icon>
                        </ds-trigger>
                      )}
                      <ds-trigger
                        target="#v2n-explorer"
                        action={`startMove:${JSON.stringify([entry.relative_path])}`}
                        type="button"
                        mods="xs,stl-3"
                        label={`Déplacer ${entry.name}`}
                      >
                        <ds-icon type="pencil"></ds-icon>
                      </ds-trigger>
                      <ds-trigger
                        target="#v2n-explorer"
                        action={`deleteEntryByPath:${JSON.stringify([entry.relative_path])}`}
                        type="button"
                        mods="xs,stl-1,danger"
                        label={`Supprimer ${entry.name}`}
                      >
                        <ds-icon type="trash"></ds-icon>
                      </ds-trigger>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </ds-block>
      </div>
    );
  }
}
