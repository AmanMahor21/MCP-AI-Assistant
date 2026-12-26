import { BaseAdapterPlugin } from './base.adapter';
import type { AdapterCapability, PluginContext, ChipAnchors } from '../plugin-types';
import { inputChips } from '../../services/input-chips';

/**
 * Meta AI Adapter for Meta AI (meta.ai / www.meta.ai)
 *
 * Provides text insertion (Lexical contenteditable composer), form submission,
 * file attachment, input-chip anchoring, and MCP popover toolbar integration.
 */
export class MetaAdapter extends BaseAdapterPlugin {
  readonly name = 'MetaAdapter';
  readonly version = '1.0.0';
  readonly hostnames = ['meta.ai', 'www.meta.ai'];
  readonly capabilities: AdapterCapability[] = [
    'text-insertion',
    'form-submission',
    'file-attachment',
    'dom-manipulation',
  ];

  // CSS selectors verified against live Meta AI DOM.
  // Note: Meta AI renders a hidden prehydration <textarea data-testid="composer-input"> inside
  // <div class="hidden"> alongside the visible Lexical <div contenteditable="true" data-testid="composer-input">.
  // Always require [contenteditable="true"] / [data-lexical-editor="true"] so we never target the hidden textarea.
  private readonly selectors = {
    CHAT_INPUT:
      '[data-testid="composer-input"][contenteditable="true"], div[role="textbox"][data-lexical-editor="true"]',
    SUBMIT_BUTTON: 'button[data-testid="composer-send-button"], button[aria-label="Send"]',
    FILE_UPLOAD_BUTTON:
      'button[data-testid="composer-add-attachment-button"], button[aria-label="Add attachment"]',
    FILE_INPUT: 'input[type="file"][multiple], input[type="file"]',
    MAIN_PANEL: 'div[role="feed"][aria-label="Conversation messages"], div[data-initial-load-composer]',
    DROP_ZONE:
      '[data-testid="composer-input"][contenteditable="true"], div[data-lexical-editor="true"], div[data-initial-load-composer]',
    FILE_PREVIEW: '[data-testid*="attachment"], [aria-label*="Remove attachment"]',
    BUTTON_INSERTION_CONTAINER: 'div.flex.min-h-12.shrink-0.items-center',
    FALLBACK_INSERTION: 'div[data-initial-load-composer] div.relative.w-full > div, div[data-initial-load-composer]',
  };

  private lastUrl = '';
  private urlCheckInterval: NodeJS.Timeout | null = null;

  private mcpPopoverContainer: HTMLElement | null = null;
  private mcpPopoverRoot: any = null;
  private mutationObserver: MutationObserver | null = null;
  private popoverCheckInterval: NodeJS.Timeout | null = null;

  private storeEventListenersSetup = false;
  private domObserversSetup = false;
  private uiIntegrationSetup = false;
  private adapterStylesInjected = false;

  private static instanceCount = 0;
  private instanceId: number;

  constructor() {
    super();
    MetaAdapter.instanceCount++;
    this.instanceId = MetaAdapter.instanceCount;
    console.debug(`[MetaAdapter] Instance #${this.instanceId} created. Total instances: ${MetaAdapter.instanceCount}`);
  }

  async initialize(context: PluginContext): Promise<void> {
    if (this.currentStatus === 'initializing' || this.currentStatus === 'active') {
      this.context?.logger.warn(
        `Meta adapter instance #${this.instanceId} already initialized or active, skipping re-initialization`,
      );
      return;
    }

    await super.initialize(context);
    this.context.logger.debug(`Initializing Meta adapter instance #${this.instanceId}...`);

    this.lastUrl = window.location.href;
    this.setupUrlTracking();
    this.setupStoreEventListeners();
  }

  async activate(): Promise<void> {
    if (this.currentStatus === 'active') {
      this.context?.logger.warn(`Meta adapter instance #${this.instanceId} already active, skipping re-activation`);
      return;
    }

    await super.activate();
    this.context.logger.debug(`Activating Meta adapter instance #${this.instanceId}...`);

    this.injectMetaButtonStyles();
    this.setupDOMObservers();
    this.setupUIIntegration();

    this.context.eventBus.emit('adapter:activated', {
      pluginName: this.name,
      timestamp: Date.now(),
    });
  }

  async deactivate(): Promise<void> {
    if (this.currentStatus === 'inactive' || this.currentStatus === 'disabled') {
      this.context?.logger.warn('Meta adapter already inactive, skipping deactivation');
      return;
    }

    await super.deactivate();
    this.context.logger.debug('Deactivating Meta adapter...');

    this.cleanupUIIntegration();
    this.cleanupDOMObservers();
    inputChips.teardown();

    this.storeEventListenersSetup = false;
    this.domObserversSetup = false;
    this.uiIntegrationSetup = false;

    this.context.eventBus.emit('adapter:deactivated', {
      pluginName: this.name,
      timestamp: Date.now(),
    });
  }

  async cleanup(): Promise<void> {
    await super.cleanup();
    this.context.logger.debug('Cleaning up Meta adapter...');

    if (this.urlCheckInterval) {
      clearInterval(this.urlCheckInterval);
      this.urlCheckInterval = null;
    }

    if (this.popoverCheckInterval) {
      clearInterval(this.popoverCheckInterval);
      this.popoverCheckInterval = null;
    }

    const styleElement = document.getElementById('mcp-meta-button-styles');
    if (styleElement) {
      styleElement.remove();
      this.adapterStylesInjected = false;
    }

    this.cleanupUIIntegration();
    this.cleanupDOMObservers();
    inputChips.teardown();

    this.storeEventListenersSetup = false;
    this.domObserversSetup = false;
    this.uiIntegrationSetup = false;
  }

  private findChatInput(): HTMLElement | null {
    const selectors = this.selectors.CHAT_INPUT.split(', ');
    for (const selector of selectors) {
      const el = document.querySelector(selector.trim()) as HTMLElement | null;
      if (el) return el;
    }
    return null;
  }

  /**
   * Insert text into the Meta AI Lexical composer.
   */
  async insertText(
    text: string,
    options?: {
      targetElement?: HTMLElement;
      source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown';
      label?: string;
    },
  ): Promise<boolean> {
    if (inputChips.tryCapture(this, text, options)) {
      this.emitExecutionCompleted('insertText', { text }, { success: true, method: 'chip-capture' });
      return true;
    }

    this.context.logger.debug(
      `Attempting to insert text into Meta AI chat input: ${text.substring(0, 50)}${text.length > 50 ? '...' : ''}`,
    );

    const targetElement = options?.targetElement ?? this.findChatInput();
    if (!targetElement) {
      this.context.logger.error('Could not find Meta AI chat input element');
      this.emitExecutionFailed('insertText', 'Chat input element not found');
      return false;
    }

    try {
      return await this.insertTextViaLexicalPaste(targetElement, text);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.context.logger.error(`Error inserting text into Meta AI chat input: ${errorMessage}`);
      this.emitExecutionFailed('insertText', errorMessage);
      return false;
    }
  }

  /**
   * Insert text into Meta AI's Lexical contenteditable composer.
   *
   * Lexical ignores synthetic InputEvents and reverts direct innerHTML mutations.
   * Dispatching a synthetic ClipboardEvent('paste') updates Lexical's editor state
   * and enables the send button; document.execCommand('insertText') is kept as fallback.
   */
  private async insertTextViaLexicalPaste(element: HTMLElement, text: string): Promise<boolean> {
    try {
      const before = this.getElementContent(element);
      const hasExisting = before.trim().length > 0;
      const toInsert = hasExisting ? '\n\n' + text : text;

      const focusEnd = () => {
        element.focus();
        const range = document.createRange();
        range.selectNodeContents(element);
        range.collapse(false);
        const selection = window.getSelection();
        if (selection) {
          selection.removeAllRanges();
          selection.addRange(range);
        }
      };

      focusEnd();
      const dataTransfer = new DataTransfer();
      dataTransfer.setData('text/plain', toInsert);
      element.dispatchEvent(
        new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: dataTransfer,
        }),
      );

      await new Promise(resolve => setTimeout(resolve, 50));
      let after = this.getElementContent(element);
      let method = 'lexical-paste';

      if (after.length <= before.length) {
        focusEnd();
        document.execCommand('insertText', false, toInsert);
        await new Promise(resolve => setTimeout(resolve, 50));
        after = this.getElementContent(element);
        method = 'execCommand-insertText';
      }

      if (after.length <= before.length) {
        this.context.logger.error('Meta AI Lexical paste and execCommand did not change composer content');
        this.emitExecutionFailed('insertText', 'Composer content unchanged after paste insertion');
        return false;
      }

      this.emitExecutionCompleted(
        'insertText',
        { text },
        {
          success: true,
          originalLength: before.length,
          newLength: text.length,
          totalLength: after.length,
          method,
        },
      );

      this.context.logger.debug(
        `Text inserted via ${method}. Before: ${before.length}, Added: ${text.length}, After: ${after.length}`,
      );
      return true;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.context.logger.error(`Meta AI Lexical insertion failed: ${errorMessage}`);
      this.emitExecutionFailed('insertText', `Lexical insertion failed: ${errorMessage}`);
      return false;
    }
  }

  private isContentEditableElement(element: HTMLElement): boolean {
    return (
      element.isContentEditable ||
      element.getAttribute('contenteditable') === 'true' ||
      element.hasAttribute('contenteditable')
    );
  }

  private getElementContent(element: HTMLElement): string {
    if (this.isContentEditableElement(element)) {
      return element.textContent || element.innerText || '';
    }
    return (element as HTMLInputElement | HTMLTextAreaElement).value || '';
  }

  getChipAnchors(): ChipAnchors | null {
    const input = this.findChatInput();
    if (!input) return null;
    // The rounded-32 composer pill sets overflow:hidden; place the chip host in its
    // immediate wrapper (div.relative.w-full) right above the pill so chips never clip.
    const pill = input.closest('div[class*="rounded-32"]');
    const container = (pill?.parentElement ??
      input.closest('div[data-initial-load-composer]') ??
      input.parentElement) as HTMLElement | null;
    if (!container) return null;
    return { input, container, submitButtonSelector: this.selectors.SUBMIT_BUTTON };
  }

  /**
   * Submit the current text in the Meta AI chat input.
   */
  async submitForm(options?: { formElement?: HTMLFormElement }): Promise<boolean> {
    await inputChips.flushBeforeSubmit(this);

    this.context.logger.debug('Attempting to submit Meta AI chat input');

    let submitButton: HTMLButtonElement | null = null;
    const selectors = this.selectors.SUBMIT_BUTTON.split(', ');
    for (const selector of selectors) {
      submitButton = document.querySelector(selector.trim()) as HTMLButtonElement | null;
      if (submitButton) {
        this.context.logger.debug(`Found submit button using selector: ${selector.trim()}`);
        break;
      }
    }

    if (submitButton) {
      try {
        const isDisabled = (btn: HTMLButtonElement) =>
          btn.disabled ||
          btn.getAttribute('disabled') !== null ||
          btn.getAttribute('aria-disabled') === 'true' ||
          btn.classList.contains('disabled');

        if (isDisabled(submitButton)) {
          this.context.logger.warn('Meta AI submit button is disabled, waiting for it to be enabled');
          const maxWaitTime = 5000;
          const startTime = Date.now();
          while (Date.now() - startTime < maxWaitTime && isDisabled(submitButton)) {
            await new Promise(resolve => setTimeout(resolve, 250));
          }
          if (isDisabled(submitButton)) {
            this.context.logger.warn('Submit button remained disabled, falling back to Enter key');
            return this.submitWithEnterKey();
          }
        }

        const rect = submitButton.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) {
          this.context.logger.warn('Meta AI submit button is not visible, falling back to Enter key');
          return this.submitWithEnterKey();
        }

        submitButton.click();

        this.emitExecutionCompleted(
          'submitForm',
          { formElement: options?.formElement?.tagName || 'unknown' },
          {
            success: true,
            method: 'submitButton.click',
            buttonSelector: selectors.find(s => document.querySelector(s.trim()) === submitButton),
          },
        );

        this.context.logger.debug('Meta AI chat input submitted successfully via button click');
        return true;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        this.context.logger.error(`Error clicking submit button: ${errorMessage}, falling back to Enter key`);
        return this.submitWithEnterKey();
      }
    }

    this.context.logger.warn('Could not find Meta AI submit button, falling back to Enter key');
    return this.submitWithEnterKey();
  }

  private async submitWithEnterKey(): Promise<boolean> {
    try {
      const chatInput = this.findChatInput();
      if (!chatInput) {
        this.emitExecutionFailed('submitForm', 'Chat input element not found for Enter key fallback');
        return false;
      }

      chatInput.focus();
      for (const eventType of ['keydown', 'keypress', 'keyup']) {
        chatInput.dispatchEvent(
          new KeyboardEvent(eventType, {
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true,
          }),
        );
      }

      this.emitExecutionCompleted('submitForm', {}, { success: true, method: 'enterKey' });
      this.context.logger.debug('Meta AI chat input submitted successfully via Enter key');
      return true;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.context.logger.error(`Error submitting with Enter key: ${errorMessage}`);
      this.emitExecutionFailed('submitForm', errorMessage);
      return false;
    }
  }

  /**
   * Attach a file to the Meta AI chat input.
   */
  async attachFile(file: File, options?: { inputElement?: HTMLInputElement }): Promise<boolean> {
    this.context.logger.debug(`Attempting to attach file: ${file.name} (${file.size} bytes, ${file.type})`);

    try {
      if (!file || file.size === 0) {
        this.emitExecutionFailed('attachFile', 'Invalid file: file is empty or null');
        return false;
      }

      if (!this.supportsFileUpload()) {
        this.emitExecutionFailed('attachFile', 'File upload not supported on current page');
        return false;
      }

      if (await this.attachFileViaInput(file, options?.inputElement)) {
        this.emitExecutionCompleted(
          'attachFile',
          { fileName: file.name, fileType: file.type, fileSize: file.size },
          { success: true, method: 'file-input' },
        );
        return true;
      }

      if (await this.attachFileViaDragDrop(file)) {
        this.emitExecutionCompleted(
          'attachFile',
          { fileName: file.name, fileType: file.type, fileSize: file.size },
          { success: true, method: 'drag-drop' },
        );
        return true;
      }

      const clipboardOk = await this.attachFileViaClipboard(file);
      this.emitExecutionCompleted(
        'attachFile',
        { fileName: file.name, fileType: file.type, fileSize: file.size },
        { success: clipboardOk, method: 'clipboard' },
      );
      return clipboardOk;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.context.logger.error(`Error attaching file to Meta AI: ${errorMessage}`);
      this.emitExecutionFailed('attachFile', errorMessage);
      return false;
    }
  }

  private findFileInput(explicit?: HTMLInputElement): HTMLInputElement | null {
    if (explicit) return explicit;
    // Prefer the hidden input[type="file"] inside the attachment button's wrapper
    const attachBtn = document.querySelector(this.selectors.FILE_UPLOAD_BUTTON);
    const scopedInput = attachBtn?.closest('div.flex.items-center')?.querySelector('input[type="file"]');
    if (scopedInput instanceof HTMLInputElement) return scopedInput;

    for (const selector of this.selectors.FILE_INPUT.split(', ')) {
      const input = document.querySelector(selector.trim());
      if (input instanceof HTMLInputElement) return input;
    }
    return null;
  }

  private async attachFileViaInput(file: File, explicit?: HTMLInputElement): Promise<boolean> {
    try {
      const fileInput = this.findFileInput(explicit);
      if (!fileInput) {
        this.context.logger.debug('No file input element found on Meta AI');
        return false;
      }

      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);
      fileInput.files = dataTransfer.files;
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    } catch (error) {
      this.context.logger.debug(`File input method failed: ${error}`);
      return false;
    }
  }

  private async attachFileViaDragDrop(file: File): Promise<boolean> {
    try {
      const dropZone =
        this.findChatInput() ??
        (document.querySelector('div[data-initial-load-composer]') as HTMLElement | null);
      if (!dropZone) return false;

      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);

      dropZone.addEventListener('dragover', e => e.preventDefault(), { once: true });
      dropZone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
      dropZone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
      return true;
    } catch (error) {
      this.context.logger.debug(`Drag-drop method failed: ${error}`);
      return false;
    }
  }

  private async attachFileViaClipboard(file: File): Promise<boolean> {
    try {
      await navigator.clipboard.write([new ClipboardItem({ [file.type]: file })]);
      this.findChatInput()?.focus();
      return true;
    } catch (error) {
      this.context.logger.debug(`Clipboard method failed: ${error}`);
      return false;
    }
  }

  isSupported(): boolean | Promise<boolean> {
    const currentHost = window.location.hostname.toLowerCase();
    const currentUrl = window.location.href;

    const isMetaHost = currentHost === 'meta.ai' || currentHost.endsWith('.meta.ai');
    if (!isMetaHost) {
      this.context.logger.debug(`Host ${currentHost} not supported by Meta adapter`);
      return false;
    }

    const isSupported = /^https:\/\/(?:www\.)?meta\.ai(\/.*)?$/.test(currentUrl);
    this.context.logger.debug(`Meta adapter ${isSupported ? 'supports' : 'does not support'}: ${currentUrl}`);
    return isSupported;
  }

  supportsFileUpload(): boolean {
    if (this.findFileInput()) return true;
    for (const selector of this.selectors.FILE_UPLOAD_BUTTON.split(', ')) {
      if (document.querySelector(selector.trim())) return true;
    }
    for (const selector of this.selectors.DROP_ZONE.split(', ')) {
      if (document.querySelector(selector.trim())) return true;
    }
    return false;
  }

  private setupUrlTracking(): void {
    if (!this.urlCheckInterval) {
      this.urlCheckInterval = setInterval(() => {
        const currentUrl = window.location.href;
        if (currentUrl !== this.lastUrl) {
          this.context.logger.debug(`URL changed from ${this.lastUrl} to ${currentUrl}`);
          if (this.onPageChanged) {
            this.onPageChanged(currentUrl, this.lastUrl);
          }
          this.lastUrl = currentUrl;
        }
      }, 1000);
    }
  }

  private setupStoreEventListeners(): void {
    if (this.storeEventListenersSetup) {
      this.context.logger.warn(`Store event listeners already set up for instance #${this.instanceId}, skipping`);
      return;
    }

    this.context.eventBus.on('tool:execution-completed', data => {
      this.handleToolExecutionCompleted(data);
    });

    this.context.eventBus.on('ui:sidebar-toggle', data => {
      this.context.logger.debug('Sidebar toggled:', data);
    });

    this.storeEventListenersSetup = true;
  }

  private setupDOMObservers(): void {
    if (this.domObserversSetup) {
      this.context.logger.warn(`DOM observers already set up for instance #${this.instanceId}, skipping`);
      return;
    }

    this.mutationObserver = new MutationObserver(mutations => {
      let shouldReinject = false;
      for (const mutation of mutations) {
        if (mutation.type === 'childList' && !document.getElementById('mcp-popover-container')) {
          shouldReinject = true;
          break;
        }
      }

      if (shouldReinject && this.findButtonInsertionPoint()) {
        this.context.logger.debug('MCP popover removed, attempting to re-inject');
        this.setupUIIntegration();
      }
    });

    this.mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
    });

    this.domObserversSetup = true;
    this.setupPeriodicPopoverCheck();
  }

  private setupUIIntegration(): void {
    if (!this.uiIntegrationSetup) {
      this.context.logger.debug(`Setting up UI integration for Meta adapter instance #${this.instanceId}`);
      this.uiIntegrationSetup = true;
    }

    this.waitForPageReady()
      .then(() => this.injectMCPPopoverWithRetry())
      .catch(error => {
        this.context.logger.warn('Failed to wait for Meta AI page ready:', error);
      });
  }

  private async waitForPageReady(): Promise<void> {
    return new Promise((resolve, reject) => {
      let attempts = 0;
      const maxAttempts = 10;

      const checkReady = () => {
        attempts++;
        if (this.findButtonInsertionPoint()) {
          resolve();
        } else if (attempts >= maxAttempts) {
          reject(new Error('No insertion point found after maximum attempts'));
        } else {
          setTimeout(checkReady, 500);
        }
      };
      setTimeout(checkReady, 100);
    });
  }

  private injectMCPPopoverWithRetry(maxRetries = 5): void {
    const attemptInjection = (attempt: number) => {
      if (document.getElementById('mcp-popover-container')) return;

      const insertionPoint = this.findButtonInsertionPoint();
      if (insertionPoint) {
        this.injectMCPPopover(insertionPoint);
      } else if (attempt < maxRetries) {
        setTimeout(() => attemptInjection(attempt + 1), 1000);
      } else {
        this.context.logger.warn('Failed to inject MCP popover on Meta AI after maximum retries');
      }
    };

    attemptInjection(1);
  }

  private setupPeriodicPopoverCheck(): void {
    if (!this.popoverCheckInterval) {
      this.popoverCheckInterval = setInterval(() => {
        if (!document.getElementById('mcp-popover-container') && this.findButtonInsertionPoint()) {
          this.injectMCPPopoverWithRetry(3);
        }
      }, 5000);
    }
  }

  private cleanupDOMObservers(): void {
    if (this.mutationObserver) {
      this.mutationObserver.disconnect();
      this.mutationObserver = null;
    }
  }

  private cleanupUIIntegration(): void {
    if (this.mcpPopoverRoot) {
      try {
        this.mcpPopoverRoot.unmount();
      } catch {
        // Ignore unmount errors if container is already detached
      }
      this.mcpPopoverRoot = null;
    }

    const popoverContainer = document.getElementById('mcp-popover-container');
    if (popoverContainer) {
      popoverContainer.remove();
    }

    this.mcpPopoverContainer = null;
  }

  private handleToolExecutionCompleted(data: any): void {
    if (!this.shouldHandleEvents()) return;
    if (this.context.stores.ui && data.execution) {
      this.context.logger.debug('Tool execution handled in Meta adapter');
    }
  }

  private findButtonInsertionPoint(): { container: Element; insertAfter: Element | null } | null {
    // Primary: inside the toolbar row (div.flex.min-h-12), immediately after the '+' attach button group
    const attachBtn = document.querySelector(this.selectors.FILE_UPLOAD_BUTTON);
    if (attachBtn) {
      const toolbar = attachBtn.closest('div.flex.min-h-12');
      if (toolbar) {
        let directChild: Element | null = attachBtn;
        while (directChild && directChild.parentElement !== toolbar) {
          directChild = directChild.parentElement;
        }
        return { container: toolbar, insertAfter: directChild };
      }
    }

    const toolbar = document.querySelector(this.selectors.BUTTON_INSERTION_CONTAINER);
    if (toolbar) {
      return { container: toolbar, insertAfter: toolbar.firstElementChild };
    }

    for (const selector of this.selectors.FALLBACK_INSERTION.split(', ')) {
      const fallback = document.querySelector(selector.trim());
      if (fallback) {
        return { container: fallback, insertAfter: null };
      }
    }

    return null;
  }

  private injectMCPPopover(insertionPoint: { container: Element; insertAfter: Element | null }): void {
    try {
      if (document.getElementById('mcp-popover-container')) return;

      const reactContainer = document.createElement('div');
      reactContainer.id = 'mcp-popover-container';
      reactContainer.style.display = 'inline-flex';
      reactContainer.style.alignItems = 'center';
      reactContainer.style.margin = '0 2px';

      const { container, insertAfter } = insertionPoint;
      if (insertAfter && insertAfter.parentNode === container) {
        container.insertBefore(reactContainer, insertAfter.nextSibling);
      } else {
        container.appendChild(reactContainer);
      }

      this.mcpPopoverContainer = reactContainer;
      this.renderMCPPopover(reactContainer);
      this.context.logger.debug('MCP popover injected and rendered successfully on Meta AI');
    } catch (error) {
      this.context.logger.error('Failed to inject MCP popover on Meta AI:', error);
    }
  }

  private renderMCPPopover(container: HTMLElement): void {
    try {
      import('react')
        .then(React => {
          import('react-dom/client')
            .then(ReactDOM => {
              import('../../components/mcpPopover/mcpPopover')
                .then(({ MCPPopover }) => {
                  const toggleStateManager = this.createToggleStateManager();
                  const adapterButtonConfig = {
                    className: 'mcp-meta-button-base',
                    contentClassName: 'mcp-meta-button-content',
                    textClassName: 'mcp-meta-button-text',
                    activeClassName: 'mcp-button-active',
                  };

                  if (this.mcpPopoverRoot) {
                    try {
                      this.mcpPopoverRoot.unmount();
                    } catch {
                      // Ignore
                    }
                  }

                  const root = ReactDOM.createRoot(container);
                  this.mcpPopoverRoot = root;
                  root.render(
                    React.createElement(MCPPopover, {
                      toggleStateManager,
                      adapterButtonConfig,
                      adapterName: this.name,
                    }),
                  );
                })
                .catch(error => this.context.logger.error('Failed to import MCPPopover component:', error));
            })
            .catch(error => this.context.logger.error('Failed to import ReactDOM:', error));
        })
        .catch(error => this.context.logger.error('Failed to import React:', error));
    } catch (error) {
      this.context.logger.error('Failed to render MCP popover:', error);
    }
  }

  private createToggleStateManager() {
    const context = this.context;

    const stateManager = {
      getState: () => {
        try {
          const uiState = context.stores.ui;
          const mcpEnabled = uiState?.mcpEnabled ?? false;
          const autoSubmitEnabled = uiState?.preferences?.autoSubmit ?? false;
          return {
            mcpEnabled,
            autoInsert: autoSubmitEnabled,
            autoSubmit: autoSubmitEnabled,
            autoExecute: false,
          };
        } catch (error) {
          context.logger.error('Error getting toggle state:', error);
          return { mcpEnabled: false, autoInsert: false, autoSubmit: false, autoExecute: false };
        }
      },

      setMCPEnabled: (enabled: boolean) => {
        try {
          if (context.stores.ui?.setMCPEnabled) {
            context.stores.ui.setMCPEnabled(enabled, 'mcp-popover-toggle');
          } else if (context.stores.ui?.setSidebarVisibility) {
            context.stores.ui.setSidebarVisibility(enabled, 'mcp-popover-toggle-fallback');
          }

          const sidebarManager = (window as any).activeSidebarManager;
          if (sidebarManager) {
            const action = enabled ? sidebarManager.show() : sidebarManager.hide();
            action.catch((error: any) => context.logger.error('Error toggling sidebar:', error));
          }
        } catch (error) {
          context.logger.error('Error in setMCPEnabled:', error);
        }
        stateManager.updateUI();
      },

      setAutoInsert: (enabled: boolean) => {
        if (context.stores.ui?.updatePreferences) {
          context.stores.ui.updatePreferences({ autoSubmit: enabled });
        }
        stateManager.updateUI();
      },

      setAutoSubmit: (enabled: boolean) => {
        if (context.stores.ui?.updatePreferences) {
          context.stores.ui.updatePreferences({ autoSubmit: enabled });
        }
        stateManager.updateUI();
      },

      setAutoExecute: (_enabled: boolean) => {
        stateManager.updateUI();
      },

      updateUI: () => {
        const popoverContainer = document.getElementById('mcp-popover-container');
        if (popoverContainer) {
          const currentState = stateManager.getState();
          popoverContainer.dispatchEvent(
            new CustomEvent('mcp:update-toggle-state', {
              detail: { toggleState: currentState },
            }),
          );
        }
      },
    };

    return stateManager;
  }

  public injectMCPPopoverManually(): void {
    this.injectMCPPopoverWithRetry();
  }

  public isMCPPopoverInjected(): boolean {
    return !!document.getElementById('mcp-popover-container');
  }

  private emitExecutionCompleted(toolName: string, parameters: any, result: any): void {
    this.context.eventBus.emit('tool:execution-completed', {
      execution: {
        id: this.generateCallId(),
        toolName,
        parameters,
        result,
        timestamp: Date.now(),
        status: 'success',
      },
    });
  }

  private emitExecutionFailed(toolName: string, error: string): void {
    this.context.eventBus.emit('tool:execution-failed', {
      toolName,
      error,
      callId: this.generateCallId(),
    });
  }

  private generateCallId(): string {
    return `meta-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
  }

  private checkAndRestoreSidebar(): void {
    const activeSidebarManager = (window as any).activeSidebarManager;
    if (!activeSidebarManager) return;
    if (!this.isMCPPopoverInjected()) {
      this.injectMCPPopoverWithRetry(3);
    }
  }

  onPageChanged?(url: string, oldUrl?: string): void {
    this.context.logger.debug(`Meta AI page changed: from ${oldUrl || 'N/A'} to ${url}`);
    this.lastUrl = url;

    if (this.isSupported()) {
      this.adapterStylesInjected = false;
      this.injectMetaButtonStyles();

      setTimeout(() => this.setupUIIntegration(), 1000);
      setTimeout(() => this.checkAndRestoreSidebar(), 1500);
    }

    this.context.eventBus.emit('app:site-changed', {
      site: url,
      hostname: window.location.hostname,
    });
  }

  onHostChanged?(newHost: string, oldHost?: string): void {
    this.context.logger.debug(`Meta AI host changed: from ${oldHost || 'N/A'} to ${newHost}`);
    if (!this.isSupported()) {
      this.context.eventBus.emit('adapter:deactivated', {
        pluginName: this.name,
        timestamp: Date.now(),
      });
    } else {
      this.setupUIIntegration();
    }
  }

  onToolDetected?(tools: any[]): void {
    tools.forEach(tool => {
      this.context.stores.tool?.addDetectedTool?.(tool);
    });
  }

  private getMetaButtonStyles(): string {
    return `
      .mcp-meta-button-base {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        position: relative;
        outline: none;
        cursor: pointer;
        white-space: nowrap;
        user-select: none;
        border-radius: 9999px;
        height: 32px;
        min-width: 32px;
        padding: 0 10px;
        gap: 6px;
        font-family: optimisticAI, "optimisticAI Fallback", Optimistic, system-ui, sans-serif;
        font-size: 14px;
        font-weight: 500;
        border: none;
        background: transparent;
        color: #1c1e21;
        transition: background-color 150ms ease, color 150ms ease, transform 150ms ease;
      }

      .mcp-meta-button-base:hover {
        background: rgba(0, 0, 0, 0.06);
      }

      .mcp-meta-button-base:active {
        transform: scale(0.98);
      }

      .mcp-meta-button-base.mcp-button-active {
        background: rgba(0, 100, 224, 0.12);
        color: #0064e0;
      }

      html.dark .mcp-meta-button-base {
        color: #ffffff;
      }

      html.dark .mcp-meta-button-base:hover {
        background: rgba(255, 255, 255, 0.1);
      }

      html.dark .mcp-meta-button-base.mcp-button-active {
        background: rgba(56, 132, 255, 0.2);
        color: #6ea8ff;
      }

      .mcp-meta-button-content {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-width: 0;
        font-weight: 500;
        position: relative;
        z-index: 1;
        height: 32px;
      }

      .mcp-meta-button-text {
        font-size: 14px;
        font-weight: 500;
        line-height: 1.2;
        color: inherit;
      }

      .mcp-meta-button-base svg,
      .mcp-meta-button-base img {
        width: 16px;
        height: 16px;
        flex-shrink: 0;
      }

      .mcp-meta-button-base img {
        border-radius: 50%;
      }

      .mcp-meta-button-base:focus-visible {
        outline: 2px solid #0064e0;
        outline-offset: 2px;
      }
    `;
  }

  private injectMetaButtonStyles(): void {
    if (this.adapterStylesInjected) return;

    try {
      const styleId = 'mcp-meta-button-styles';
      const existingStyles = document.getElementById(styleId);
      if (existingStyles) existingStyles.remove();

      const styleElement = document.createElement('style');
      styleElement.id = styleId;
      styleElement.textContent = this.getMetaButtonStyles();
      document.head.appendChild(styleElement);

      this.adapterStylesInjected = true;
      this.context.logger.debug('Meta button styles injected successfully');
    } catch (error) {
      this.context.logger.error('Failed to inject Meta button styles:', error);
    }
  }
}
