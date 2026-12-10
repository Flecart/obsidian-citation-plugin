import {
  FileSystemAdapter,
  MarkdownSourceView,
  MarkdownView,
  normalizePath,
  Plugin,
  TFile,
} from 'obsidian';
import * as path from 'path';
import * as chokidar from 'chokidar';
import * as CodeMirror from 'codemirror';

import {
  compile as compileTemplate,
  TemplateDelegate as Template,
} from 'handlebars';

import CitationEvents from './events';
import {
  InsertCitationModal,
  InsertNoteLinkModal,
  InsertNoteContentModal,
  OpenNoteModal,
} from './modals';
import { VaultExt } from './obsidian-extensions.d';
import { CitationSettingTab, CitationsPluginSettings } from './settings';
import {
  Entry,
  EntryData,
  EntryBibLaTeXAdapter,
  EntryCSLAdapter,
  IIndexable,
  Library,
} from './types';
import {
  expandSource,
  formatFor,
  LoadedSource,
  mergeSources,
  parseSourceLines,
} from './sources';
import {
  DISALLOWED_FILENAME_CHARACTERS_RE,
  Notifier,
  WorkerManager,
  WorkerManagerBlocked,
} from './util';
import LoadWorker from 'web-worker:./worker';

export default class CitationPlugin extends Plugin {
  settings: CitationsPluginSettings;
  library: Library;

  // Template compilation options
  private templateSettings = {
    noEscape: true,
  };

  private loadWorker = new WorkerManager(new LoadWorker(), {
    blockingChannel: true,
  });

  events = new CitationEvents();

  private watcher: chokidar.FSWatcher | null = null;
  private loading: Promise<Library> | null = null;
  private reloadAgain = false;

  loadErrorNotifier = new Notifier(
    'Unable to load citations. Please update Citations plugin settings.',
  );
  literatureNoteErrorNotifier = new Notifier(
    'Unable to access literature note. Please check that the literature note folder exists, or update the Citations plugin settings.',
  );

  get editor(): CodeMirror.Editor {
    const view = this.app.workspace.activeLeaf.view;
    if (!(view instanceof MarkdownView)) return null;

    const sourceView = view.sourceMode;
    return (sourceView as MarkdownSourceView).cmEditor;
  }

  async loadSettings(): Promise<void> {
    this.settings = new CitationsPluginSettings();

    const loadedSettings = await this.loadData();
    if (!loadedSettings) return;

    const toLoad = [
      'citationExportPath',
      'citationExportFormat',
      'citationExportPathsExtra',
      'literatureNoteTitleTemplate',
      'literatureNoteFolder',
      'literatureNoteContentTemplate',
      'markdownCitationTemplate',
      'alternativeMarkdownCitationTemplate',
    ];
    toLoad.forEach((setting) => {
      if (setting in loadedSettings) {
        (this.settings as IIndexable)[setting] = loadedSettings[setting];
      }
    });
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  onload(): void {
    this.loadSettings().then(() => this.init());
  }

  async init(): Promise<void> {
    if (this.settings.citationExportPath) {
      // Load library for the first time, and refresh whenever a database changes
      this.loadLibrary();
      this.watchSources();
    } else {
      // TODO show warning?
    }
    this.register(() => {
      this.watcher?.close();
      this.watcher = null;
    });

    this.addCommand({
      id: 'open-literature-note',
      name: 'Open literature note',
      hotkeys: [{ modifiers: ['Ctrl', 'Shift'], key: 'o' }],
      callback: () => {
        const modal = new OpenNoteModal(this.app, this);
        modal.open();
      },
    });

    this.addCommand({
      id: 'update-bib-data',
      name: 'Refresh citation database',
      hotkeys: [{ modifiers: ['Ctrl', 'Shift'], key: 'r' }],
      callback: () => {
        this.loadLibrary();
      },
    });

    this.addCommand({
      id: 'insert-citation',
      name: 'Insert literature note link',
      hotkeys: [{ modifiers: ['Ctrl', 'Shift'], key: 'e' }],
      callback: () => {
        const modal = new InsertNoteLinkModal(this.app, this);
        modal.open();
      },
    });

    this.addCommand({
      id: 'insert-literature-note-content',
      name: 'Insert literature note content in the current pane',
      callback: () => {
        const modal = new InsertNoteContentModal(this.app, this);
        modal.open();
      },
    });

    this.addCommand({
      id: 'insert-markdown-citation',
      name: 'Insert Markdown citation',
      callback: () => {
        const modal = new InsertCitationModal(this.app, this);
        modal.open();
      },
    });

    this.addSettingTab(new CitationSettingTab(this.app, this));
  }

  /**
   * Resolve a provided library path, allowing for relative paths rooted at
   * the vault directory.
   */
  resolveLibraryPath(rawPath: string): string {
    const vaultRoot =
      this.app.vault.adapter instanceof FileSystemAdapter
        ? this.app.vault.adapter.getBasePath()
        : '/';
    return path.resolve(vaultRoot, rawPath);
  }

  /** The main database path and the additional ones (paths or globs), resolved. */
  sourcePatterns(): string[] {
    const main = this.settings.citationExportPath;
    if (!main) return [];
    return [
      main,
      ...parseSourceLines(this.settings.citationExportPathsExtra),
    ].map((p) => this.resolveLibraryPath(p));
  }

  /** The database files to read, main first, globs expanded, without repeats. */
  sourceFiles(): string[] {
    const files: string[] = [];
    for (const p of this.sourcePatterns()) {
      for (const f of expandSource(p)) if (!files.includes(f)) files.push(f);
    }
    return files;
  }

  /**
   * (Re)start the watcher over every database path and glob: a changed, added
   * or removed file reloads the library. Called again when the settings change.
   */
  watchSources(): void {
    this.watcher?.close();
    this.watcher = null;
    const patterns = this.sourcePatterns();
    if (!patterns.length) return;
    try {
      // Wait until files are finished being written before going ahead with
      // the refresh: `change` events are accumulated until nothing shows up
      // for 500 ms.
      this.watcher = chokidar
        .watch(patterns, {
          ignoreInitial: true,
          awaitWriteFinish: { stabilityThreshold: 500 },
        })
        .on('all', (event) => {
          if (event === 'add' || event === 'change' || event === 'unlink') {
            this.loadLibrary();
          }
        });
    } catch {
      this.loadErrorNotifier.show();
    }
  }

  /**
   * Load every database and merge them. A request while a load is running is
   * not dropped: the library is loaded once more when the current load ends.
   */
  loadLibrary(): Promise<Library> {
    if (this.loading) {
      this.reloadAgain = true;
      return this.loading;
    }
    this.loading = this.loadAllSources().finally(() => {
      this.loading = null;
      if (this.reloadAgain) {
        this.reloadAgain = false;
        this.loadLibrary();
      }
    });
    return this.loading;
  }

  private async loadAllSources(): Promise<Library> {
    console.debug('Citation plugin: Reloading library');
    if (!this.settings.citationExportPath) {
      console.warn(
        'Citations plugin: citation export path is not set. Please update plugin settings.',
      );
      return null;
    }

    // Unload current library.
    this.events.trigger('library-load-start');
    this.library = null;

    const files = this.sourceFiles();
    const loaded: LoadedSource[] = [];
    for (const [i, file] of files.entries()) {
      try {
        loaded.push({ source: file, entries: await this.loadSource(file) });
      } catch (e) {
        if (e instanceof WorkerManagerBlocked) return null;
        if (i === 0) {
          // The main database is required, as before.
          console.error(e);
          this.loadErrorNotifier.show();
          return null;
        }
        // An additional database that fails is skipped, not fatal.
        console.warn(`Citation plugin: could not load ${file}`, e);
      }
    }
    // If there is a remaining error message, hide it
    this.loadErrorNotifier.hide();

    const { entries, duplicates } = mergeSources(loaded);
    this.library = new Library(entries);
    console.debug(
      `Citation plugin: successfully loaded library with ${this.library.size} entries ` +
        `from ${loaded.length} file(s)` +
        (duplicates.length
          ? `; ${
              duplicates.length
            } duplicate key(s) kept from the earlier file: ${duplicates
              .slice(0, 10)
              .join(', ')}`
          : '.'),
    );
    this.events.trigger('library-load-complete');
    return this.library;
  }

  /** One database file, parsed on the worker thread, as entries. */
  private async loadSource(filePath: string): Promise<Entry[]> {
    const buffer = await FileSystemAdapter.readLocalFile(filePath);
    // Decode file as UTF-8.
    const value = new TextDecoder('utf8').decode(new DataView(buffer));
    const format = formatFor(filePath, this.settings.citationExportFormat);
    const raw: EntryData[] = await this.loadWorker.post({
      databaseRaw: value,
      databaseType: format,
    });
    const adapter: new (data: EntryData) => Entry =
      format === 'biblatex' ? EntryBibLaTeXAdapter : EntryCSLAdapter;
    const idKey = format === 'biblatex' ? 'key' : 'id';
    return raw
      .filter((e) => (e as IIndexable)[idKey] != null)
      .map((e) => new adapter(e));
  }

  /**
   * Returns true iff the library is currently being loaded on the worker thread.
   */
  get isLibraryLoading(): boolean {
    return this.loadWorker.blocked;
  }

  get literatureNoteTitleTemplate(): Template {
    return compileTemplate(
      this.settings.literatureNoteTitleTemplate,
      this.templateSettings,
    );
  }

  get literatureNoteContentTemplate(): Template {
    return compileTemplate(
      this.settings.literatureNoteContentTemplate,
      this.templateSettings,
    );
  }

  get markdownCitationTemplate(): Template {
    return compileTemplate(
      this.settings.markdownCitationTemplate,
      this.templateSettings,
    );
  }

  get alternativeMarkdownCitationTemplate(): Template {
    return compileTemplate(
      this.settings.alternativeMarkdownCitationTemplate,
      this.templateSettings,
    );
  }

  getTitleForCitekey(citekey: string): string {
    const unsafeTitle = this.literatureNoteTitleTemplate(
      this.library.getTemplateVariablesForCitekey(citekey),
    );
    return unsafeTitle.replace(DISALLOWED_FILENAME_CHARACTERS_RE, '_');
  }

  getPathForCitekey(citekey: string): string {
    const title = this.getTitleForCitekey(citekey);
    // TODO escape note title
    return path.join(this.settings.literatureNoteFolder, `${title}.md`);
  }

  getInitialContentForCitekey(citekey: string): string {
    return this.literatureNoteContentTemplate(
      this.library.getTemplateVariablesForCitekey(citekey),
    );
  }

  getMarkdownCitationForCitekey(citekey: string): string {
    return this.markdownCitationTemplate(
      this.library.getTemplateVariablesForCitekey(citekey),
    );
  }

  getAlternativeMarkdownCitationForCitekey(citekey: string): string {
    return this.alternativeMarkdownCitationTemplate(
      this.library.getTemplateVariablesForCitekey(citekey),
    );
  }

  /**
   * Run a case-insensitive search for the literature note file corresponding to
   * the given citekey. If no corresponding file is found, create one.
   */
  async getOrCreateLiteratureNoteFile(citekey: string): Promise<TFile> {
    const filePath = this.getPathForCitekey(citekey);
    const normalizedPath = normalizePath(filePath);

    let file = this.app.vault.getAbstractFileByPath(normalizedPath);
    if (file == null) {
      const splittedPath = normalizedPath.split(path.sep);
      const fileName = splittedPath[splittedPath.length - 1].toLowerCase();

      // First try a case-insensitive lookup.
      const matches = this.app.vault
        .getMarkdownFiles()
        .filter((f) => f.name.toLowerCase() == fileName);
      if (matches.length > 0) {
        file = matches[0];
      } else {
        try {
          file = await this.app.vault.create(
            filePath,
            this.getInitialContentForCitekey(citekey),
          );
        } catch (exc) {
          this.literatureNoteErrorNotifier.show();
          throw exc;
        }
      }
    }

    return file as TFile;
  }

  async openLiteratureNote(citekey: string, newPane: boolean): Promise<void> {
    this.getOrCreateLiteratureNoteFile(citekey)
      .then((file: TFile) => {
        this.app.workspace.getLeaf(newPane).openFile(file);
      })
      .catch(console.error);
  }

  async insertLiteratureNoteLink(citekey: string): Promise<void> {
    this.getOrCreateLiteratureNoteFile(citekey)
      .then((file: TFile) => {
        const useMarkdown: boolean = (<VaultExt>this.app.vault).getConfig(
          'useMarkdownLinks',
        );
        const title = this.getTitleForCitekey(citekey);

        let linkText: string;
        if (useMarkdown) {
          const uri = encodeURI(
            this.app.metadataCache.fileToLinktext(file, '', false),
          );
          linkText = `[${title}](${uri})`;
        } else {
          linkText = `[[${title}]]`;
        }

        this.editor.replaceSelection(linkText);
      })
      .catch(console.error);
  }

  /**
   * Format literature note content for a given reference and insert in the
   * currently active pane.
   */
  async insertLiteratureNoteContent(citekey: string): Promise<void> {
    const content = this.getInitialContentForCitekey(citekey);
    this.editor.replaceRange(content, this.editor.getCursor());
  }

  async insertMarkdownCitation(
    citekey: string,
    alternative = false,
  ): Promise<void> {
    const func = alternative
      ? this.getAlternativeMarkdownCitationForCitekey
      : this.getMarkdownCitationForCitekey;
    const citation = func.bind(this)(citekey);

    this.editor.replaceRange(citation, this.editor.getCursor());
  }
}
