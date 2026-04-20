import { App, MarkdownView, Notice, Plugin, PluginSettingTab, Setting } from 'obsidian';
import { EditorView, ViewPlugin, ViewUpdate } from '@codemirror/view';

// ─── Types ────────────────────────────────────────────────────────────────────

interface DrawOverlaySettings {
    strokeColor: string;
    strokeWidth: number;
    eraserWidth: number;
}

const DEFAULT_SETTINGS: DrawOverlaySettings = {
    strokeColor: '#e03131',
    strokeWidth: 3,
    eraserWidth: 24,
};

interface PluginData {
    settings: DrawOverlaySettings;
    /** filePath → base64 PNG data URL */
    drawings: Record<string, string>;
}

interface Point {
    x: number;
    y: number;
}

interface Stroke {
    points: Point[];
    color: string;
    width: number;
    isEraser: boolean;
}

// ─── Module-level reference to the running plugin instance ───────────────────

let plugin: ObsidianDrawPlugin | null = null;

// ─── Canvas Overlay (CodeMirror 6 ViewPlugin) ─────────────────────────────────

class CanvasOverlay {
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
    filePath: string | null = null;
    isDrawing = false;
    lastX = 0;
    lastY = 0;

    /** Vector stroke history — used for undo and resize repainting */
    strokes: Stroke[] = [];
    currentStroke: Stroke | null = null;

    /** Flat image loaded from storage; does not participate in undo */
    baseImage: HTMLImageElement | null = null;

    constructor(public view: EditorView) {
        this.canvas = document.createElement('canvas');
        this.canvas.style.position = 'absolute';
        this.canvas.style.top = '0';
        this.canvas.style.left = '0';
        this.canvas.style.zIndex = '250';
        this.canvas.style.pointerEvents = 'none';

        // Ensure the scroll container is relatively positioned so the
        // absolute canvas is placed relative to its top-left corner.
        (view.scrollDOM as HTMLElement).style.position = 'relative';
        view.scrollDOM.appendChild(this.canvas);

        const ctx = this.canvas.getContext('2d');
        if (!ctx) throw new Error('[DrawOverlay] Cannot get 2D canvas context');
        this.ctx = ctx;

        this.resizeCanvas();
        this.registerCanvasEvents();

        this.filePath = this.resolveFilePath();
        if (this.filePath) this.loadDrawing(this.filePath);

        window.addEventListener('draw-overlay:toggle', this.onToggle);
        window.addEventListener('draw-overlay:undo', this.onUndo);
        window.addEventListener('draw-overlay:clear', this.onClear);
    }

    // ── File resolution ───────────────────────────────────────────────────────

    private resolveFilePath(): string | null {
        try {
            const app = (window as any).app as App;
            for (const leaf of app.workspace.getLeavesOfType('markdown')) {
                const mv = leaf.view as MarkdownView;
                if ((mv.editor as any)?.cm === this.view) {
                    return mv.file?.path ?? null;
                }
            }
            return app.workspace.getActiveFile()?.path ?? null;
        } catch {
            return null;
        }
    }

    private isActiveView(): boolean {
        try {
            const app = (window as any).app as App;
            const mv = app.workspace.getActiveViewOfType(MarkdownView);
            return !!mv && (mv.editor as any)?.cm === this.view;
        } catch {
            return false;
        }
    }

    // ── Persistence ───────────────────────────────────────────────────────────

    private loadDrawing(filePath: string) {
        const dataUrl = plugin?.drawings[filePath];
        if (!dataUrl) return;

        const img = new Image();
        img.onload = () => {
            this.baseImage = img;
            this.repaint();
        };
        img.src = dataUrl;
    }

    async saveDrawing() {
        if (!plugin || !this.filePath) return;

        const hasContent = this.baseImage !== null || this.strokes.length > 0;
        if (!hasContent) {
            delete plugin.drawings[this.filePath];
        } else {
            plugin.drawings[this.filePath] = this.canvas.toDataURL('image/png');
        }
        await plugin.persistData();
    }

    // ── Canvas rendering ──────────────────────────────────────────────────────

    private repaint() {
        this.ctx.globalCompositeOperation = 'source-over';
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

        if (this.baseImage) {
            this.ctx.drawImage(this.baseImage, 0, 0);
        }

        for (const stroke of this.strokes) {
            this.paintStroke(stroke);
        }

        this.ctx.globalCompositeOperation = 'source-over';
    }

    private paintStroke(stroke: Stroke) {
        if (stroke.points.length === 0) return;
        const { ctx } = this;

        ctx.save();
        ctx.lineWidth = stroke.width;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        if (stroke.isEraser) {
            ctx.globalCompositeOperation = 'destination-out';
            ctx.strokeStyle = 'rgba(0,0,0,1)';
        } else {
            ctx.globalCompositeOperation = 'source-over';
            ctx.strokeStyle = stroke.color;
        }

        ctx.beginPath();
        ctx.moveTo(stroke.points[0].x, stroke.points[0].y);

        for (let i = 1; i < stroke.points.length - 1; i++) {
            const midX = (stroke.points[i].x + stroke.points[i + 1].x) / 2;
            const midY = (stroke.points[i].y + stroke.points[i + 1].y) / 2;
            ctx.quadraticCurveTo(stroke.points[i].x, stroke.points[i].y, midX, midY);
        }

        const last = stroke.points[stroke.points.length - 1];
        ctx.lineTo(last.x, last.y);
        ctx.stroke();
        ctx.restore();
    }

    resizeCanvas() {
        const newW = Math.max(this.view.scrollDOM.scrollWidth, this.view.scrollDOM.clientWidth, 400);
        const newH = Math.max(this.view.scrollDOM.scrollHeight, this.view.scrollDOM.clientHeight, 2000);

        if (this.canvas.width === newW && this.canvas.height === newH) return;

        this.canvas.width = newW;
        this.canvas.height = newH;
        this.repaint();
    }

    // ── Event registration ────────────────────────────────────────────────────

    private registerCanvasEvents() {
        this.canvas.addEventListener('mousedown', this.onMouseDown);
        this.canvas.addEventListener('mousemove', this.onMouseMove);
        this.canvas.addEventListener('mouseup', this.onMouseUp);
        this.canvas.addEventListener('mouseleave', this.onMouseUp);
        this.canvas.addEventListener('touchstart', this.onTouchStart, { passive: false });
        this.canvas.addEventListener('touchmove', this.onTouchMove, { passive: false });
        this.canvas.addEventListener('touchend', this.onMouseUp);
    }

    // ── Coordinate helper ─────────────────────────────────────────────────────

    private getCoords(clientX: number, clientY: number): Point {
        const rect = this.canvas.getBoundingClientRect();
        const scaleX = this.canvas.width / rect.width;
        const scaleY = this.canvas.height / rect.height;
        return {
            x: (clientX - rect.left) * scaleX,
            y: (clientY - rect.top) * scaleY,
        };
    }

    // ── Mouse handlers ────────────────────────────────────────────────────────

    onMouseDown = (e: MouseEvent) => {
        e.preventDefault();
        this.beginStroke(this.getCoords(e.clientX, e.clientY));
    };

    onMouseMove = (e: MouseEvent) => {
        if (!this.isDrawing) return;
        e.preventDefault();
        this.continueStroke(this.getCoords(e.clientX, e.clientY));
    };

    onMouseUp = () => {
        if (this.isDrawing) this.endStroke();
    };

    // ── Touch / stylus handlers ───────────────────────────────────────────────

    onTouchStart = (e: TouchEvent) => {
        e.preventDefault();
        this.beginStroke(this.getCoords(e.touches[0].clientX, e.touches[0].clientY));
    };

    onTouchMove = (e: TouchEvent) => {
        if (!this.isDrawing) return;
        e.preventDefault();
        this.continueStroke(this.getCoords(e.touches[0].clientX, e.touches[0].clientY));
    };

    // ── Stroke lifecycle ──────────────────────────────────────────────────────

    private beginStroke(pt: Point) {
        this.isDrawing = true;
        this.lastX = pt.x;
        this.lastY = pt.y;

        const s = plugin?.settings ?? DEFAULT_SETTINGS;
        const isEraser = plugin?.isEraserMode ?? false;

        this.currentStroke = {
            points: [pt],
            color: s.strokeColor,
            width: isEraser ? s.eraserWidth : s.strokeWidth,
            isEraser,
        };

        this.ctx.beginPath();
        this.ctx.moveTo(pt.x, pt.y);
    }

    private continueStroke(pt: Point) {
        if (!this.currentStroke) return;
        this.currentStroke.points.push(pt);

        const { ctx, currentStroke } = this;
        ctx.lineWidth = currentStroke.width;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        if (currentStroke.isEraser) {
            ctx.globalCompositeOperation = 'destination-out';
            ctx.strokeStyle = 'rgba(0,0,0,1)';
        } else {
            ctx.globalCompositeOperation = 'source-over';
            ctx.strokeStyle = currentStroke.color;
        }

        // Smooth lines with quadratic bezier midpoint technique
        const midX = (this.lastX + pt.x) / 2;
        const midY = (this.lastY + pt.y) / 2;
        ctx.quadraticCurveTo(this.lastX, this.lastY, midX, midY);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(midX, midY);

        this.lastX = pt.x;
        this.lastY = pt.y;
    }

    private endStroke() {
        this.isDrawing = false;
        this.ctx.beginPath();
        this.ctx.globalCompositeOperation = 'source-over';

        if (this.currentStroke && this.currentStroke.points.length > 0) {
            this.strokes.push(this.currentStroke);
            this.currentStroke = null;
            this.saveDrawing();
        }
    }

    // ── Global event handlers ─────────────────────────────────────────────────

    onToggle = (e: Event) => {
        const { enabled } = (e as CustomEvent<{ enabled: boolean }>).detail;
        this.canvas.style.pointerEvents = enabled ? 'auto' : 'none';
        this.canvas.style.cursor = enabled ? 'crosshair' : '';
    };

    onUndo = () => {
        if (!this.isActiveView()) return;
        if (this.strokes.length === 0) {
            new Notice('Nothing to undo.');
            return;
        }
        this.strokes.pop();
        this.repaint();
        this.saveDrawing();
    };

    onClear = () => {
        if (!this.isActiveView()) return;
        this.strokes = [];
        this.baseImage = null;
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        this.saveDrawing();
    };

    // ── CM6 lifecycle ─────────────────────────────────────────────────────────

    update(update: ViewUpdate) {
        if (update.geometryChanged) this.resizeCanvas();
    }

    destroy() {
        this.saveDrawing();
        this.canvas.remove();
        window.removeEventListener('draw-overlay:toggle', this.onToggle);
        window.removeEventListener('draw-overlay:undo', this.onUndo);
        window.removeEventListener('draw-overlay:clear', this.onClear);
    }
}

const canvasOverlayExtension = ViewPlugin.fromClass(CanvasOverlay);

// ─── Floating Draw Toolbar ────────────────────────────────────────────────────

class DrawToolbar {
    el: HTMLDivElement;
    private eraserBtn: HTMLButtonElement | null = null;

    constructor(private pluginRef: ObsidianDrawPlugin) {
        this.el = document.createElement('div');
        this.el.id = 'draw-overlay-toolbar';
        this.el.style.cssText = [
            'position:fixed',
            'bottom:52px',
            'left:50%',
            'transform:translateX(-50%)',
            'z-index:9999',
            'background:var(--background-secondary)',
            'border:1px solid var(--background-modifier-border)',
            'border-radius:10px',
            'padding:6px 12px',
            'display:none',
            'align-items:center',
            'gap:8px',
            'box-shadow:0 4px 20px rgba(0,0,0,0.25)',
            'user-select:none',
        ].join(';');

        this.build();
        document.body.appendChild(this.el);
    }

    private sep() {
        const d = document.createElement('div');
        d.style.cssText = 'width:1px;height:22px;background:var(--background-modifier-border);flex-shrink:0;';
        this.el.appendChild(d);
    }

    private btn(
        label: string,
        title: string,
        onClick: (b: HTMLButtonElement) => void,
    ): HTMLButtonElement {
        const b = document.createElement('button');
        b.textContent = label;
        b.title = title;
        b.style.cssText =
            'background:none;border:none;padding:4px 8px;border-radius:5px;' +
            'cursor:pointer;font-size:16px;color:var(--text-normal);transition:background 0.1s;';
        b.addEventListener('mouseenter', () => {
            if (!b.classList.contains('dro-active'))
                b.style.background = 'var(--background-modifier-hover)';
        });
        b.addEventListener('mouseleave', () => {
            if (!b.classList.contains('dro-active')) b.style.background = 'none';
        });
        b.addEventListener('click', () => onClick(b));
        this.el.appendChild(b);
        return b;
    }

    private build() {
        // ── Color picker ──────────────────────────────────────────────────────
        const colorInput = document.createElement('input');
        colorInput.type = 'color';
        colorInput.value = this.pluginRef.settings.strokeColor;
        colorInput.title = 'Stroke color';
        colorInput.style.cssText =
            'width:30px;height:30px;padding:0;border:none;cursor:pointer;border-radius:4px;background:none;';
        colorInput.addEventListener('input', () => {
            this.pluginRef.settings.strokeColor = colorInput.value;
            this.pluginRef.saveSettings();
        });
        this.el.appendChild(colorInput);

        this.sep();

        // ── Stroke width ──────────────────────────────────────────────────────
        const sizeLabel = document.createElement('span');
        sizeLabel.textContent = 'Size';
        sizeLabel.style.cssText = 'font-size:12px;color:var(--text-muted);white-space:nowrap;';
        this.el.appendChild(sizeLabel);

        const widthRange = document.createElement('input');
        widthRange.type = 'range';
        widthRange.min = '1';
        widthRange.max = '30';
        widthRange.value = String(this.pluginRef.settings.strokeWidth);
        widthRange.style.cssText = 'width:72px;cursor:pointer;';
        widthRange.addEventListener('input', () => {
            this.pluginRef.settings.strokeWidth = parseInt(widthRange.value);
            this.pluginRef.saveSettings();
        });
        this.el.appendChild(widthRange);

        this.sep();

        // ── Eraser ────────────────────────────────────────────────────────────
        this.eraserBtn = this.btn('⌫', 'Toggle Eraser', (b) => {
            this.pluginRef.isEraserMode = !this.pluginRef.isEraserMode;
            b.classList.toggle('dro-active', this.pluginRef.isEraserMode);
            b.style.background = this.pluginRef.isEraserMode
                ? 'var(--interactive-accent)'
                : 'none';
            b.style.color = this.pluginRef.isEraserMode
                ? 'var(--text-on-accent)'
                : 'var(--text-normal)';
        });

        this.sep();

        // ── Undo ──────────────────────────────────────────────────────────────
        this.btn('↩', 'Undo last stroke (Ctrl+Z)', () => {
            window.dispatchEvent(new CustomEvent('draw-overlay:undo'));
        });

        // ── Clear ─────────────────────────────────────────────────────────────
        this.btn('🗑', 'Clear all drawings on this note', () => {
            window.dispatchEvent(new CustomEvent('draw-overlay:clear'));
        });
    }

    resetEraserState() {
        if (this.eraserBtn) {
            this.eraserBtn.classList.remove('dro-active');
            this.eraserBtn.style.background = 'none';
            this.eraserBtn.style.color = 'var(--text-normal)';
        }
    }

    show() { this.el.style.display = 'flex'; }
    hide() { this.el.style.display = 'none'; }
    destroy() { this.el.remove(); }
}

// ─── Settings Tab ─────────────────────────────────────────────────────────────

class DrawOverlaySettingTab extends PluginSettingTab {
    constructor(app: App, private pluginRef: ObsidianDrawPlugin) {
        super(app, pluginRef);
    }

    display(): void {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.createEl('h2', { text: 'Draw Overlay' });

        new Setting(containerEl)
            .setName('Default stroke color')
            .setDesc('Color applied to new strokes. Can also be changed via the toolbar.')
            .addColorPicker(cp =>
                cp.setValue(this.pluginRef.settings.strokeColor)
                  .onChange(async (v) => {
                      this.pluginRef.settings.strokeColor = v;
                      await this.pluginRef.saveSettings();
                  }));

        new Setting(containerEl)
            .setName('Default stroke width')
            .setDesc('Pen thickness in pixels (1–30).')
            .addSlider(sl =>
                sl.setLimits(1, 30, 1)
                  .setValue(this.pluginRef.settings.strokeWidth)
                  .setDynamicTooltip()
                  .onChange(async (v) => {
                      this.pluginRef.settings.strokeWidth = v;
                      await this.pluginRef.saveSettings();
                  }));

        new Setting(containerEl)
            .setName('Eraser width')
            .setDesc('Eraser size in pixels (1–60).')
            .addSlider(sl =>
                sl.setLimits(1, 60, 1)
                  .setValue(this.pluginRef.settings.eraserWidth)
                  .setDynamicTooltip()
                  .onChange(async (v) => {
                      this.pluginRef.settings.eraserWidth = v;
                      await this.pluginRef.saveSettings();
                  }));

        containerEl.createEl('h3', { text: 'Data management' });

        new Setting(containerEl)
            .setName('Clear all drawings')
            .setDesc('Remove every saved drawing from this vault. This cannot be undone.')
            .addButton(btn =>
                btn.setButtonText('Clear all')
                   .setWarning()
                   .onClick(async () => {
                       this.pluginRef.drawings = {};
                       await this.pluginRef.persistData();
                       new Notice('All drawings have been cleared.');
                   }));
    }
}

// ─── Main Plugin Class ────────────────────────────────────────────────────────

export default class ObsidianDrawPlugin extends Plugin {
    settings: DrawOverlaySettings = { ...DEFAULT_SETTINGS };
    drawings: Record<string, string> = {};
    isDrawMode = false;
    isEraserMode = false;

    private toolbar: DrawToolbar | null = null;
    private ribbonIconEl: HTMLElement | null = null;

    async onload() {
        plugin = this;
        await this.loadPluginData();

        // Register the CM6 canvas extension in every markdown editor
        this.registerEditorExtension(canvasOverlayExtension);

        // Ribbon button
        this.ribbonIconEl = this.addRibbonIcon('pencil', 'Toggle Draw Mode', () =>
            this.toggleDrawMode());

        // Command palette entry + keyboard shortcut
        this.addCommand({
            id: 'toggle-draw-mode',
            name: 'Toggle Draw Mode',
            hotkeys: [{ modifiers: ['Ctrl', 'Shift'], key: 'd' }],
            callback: () => this.toggleDrawMode(),
        });

        // Ctrl/Cmd+Z while in draw mode → undo last stroke
        this.registerDomEvent(document, 'keydown', (e: KeyboardEvent) => {
            if (this.isDrawMode && (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key === 'z') {
                e.preventDefault();
                e.stopPropagation();
                window.dispatchEvent(new CustomEvent('draw-overlay:undo'));
            }
        });

        this.toolbar = new DrawToolbar(this);
        this.addSettingTab(new DrawOverlaySettingTab(this.app, this));

        console.log('[DrawOverlay] Loaded.');
    }

    onunload() {
        if (this.isDrawMode) {
            window.dispatchEvent(new CustomEvent('draw-overlay:toggle', { detail: { enabled: false } }));
        }
        this.toolbar?.destroy();
        plugin = null;
        console.log('[DrawOverlay] Unloaded.');
    }

    toggleDrawMode() {
        this.isDrawMode = !this.isDrawMode;

        if (!this.isDrawMode) {
            this.isEraserMode = false;
            this.toolbar?.resetEraserState();
        }

        window.dispatchEvent(new CustomEvent('draw-overlay:toggle', {
            detail: { enabled: this.isDrawMode },
        }));

        if (this.isDrawMode) {
            this.toolbar?.show();
            this.ribbonIconEl?.addClass('is-active');
        } else {
            this.toolbar?.hide();
            this.ribbonIconEl?.removeClass('is-active');
        }

        new Notice(`Draw Mode ${this.isDrawMode ? 'ON' : 'OFF'}`);
    }

    // ── Data persistence ──────────────────────────────────────────────────────

    async loadPluginData() {
        const saved = (await this.loadData()) as PluginData | null;
        if (saved) {
            this.settings = { ...DEFAULT_SETTINGS, ...saved.settings };
            this.drawings = saved.drawings ?? {};
        }
    }

    async saveSettings() {
        await this.persistData();
    }

    async persistData() {
        await this.saveData({ settings: this.settings, drawings: this.drawings } as PluginData);
    }
}