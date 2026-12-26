import { WorkspaceLeaf, FileView, TFile, TAbstractFile, sanitizeHTMLToDom, setIcon, Notice } from "obsidian";
import { HtmlPluginSettings, isMacPlatform, isIosPlatform, DEFAULT_SETTINGS } from './HtmlPluginSettings';
import { HtmlPluginOpMode } from './HtmlPluginOpMode';

import { extract } from "single-filez-core/processors/compression/compression-extract.js";
import * as zip from  '@zip.js/zip.js';
import { convert } from "mhtml-to-html";
import Mark from 'mark.js';
import NP from 'number-precision'

export const HTML_FILE_EXTENSIONS = ["html", "htm"];
export const VIEW_TYPE_HTML = "html-view";
export const ICON_HTML = "doc-html";
export const MHTML_FILE_EXTENSIONS = ["mht", "mhtml"];


export class HtmlView extends FileView {
	settings: HtmlPluginSettings;
	mainView!: HTMLElement;
	private watcher: ExternalChangeWatcher | null = null;
	private watcherRegistered: boolean = false;
	private pendingScrollY: number = 0;

	constructor(leaf: WorkspaceLeaf, private settings: HtmlPluginSettings) {
		super(leaf);
		this.settings = settings;
	}

	async onLoadFile(file: TFile): Promise<void> {
		// const style = getComputedStyle(this.containerEl.parentElement.querySelector('div.view-header'));
		// const width = parseFloat(style.width);
		// const height = parseFloat(style.height);
		// const tocOffset = height < width ? height : 0;
	
		this.contentEl.empty();
	
		try {
			// whole HTML file ArrayBuffer
			const contents = await this.app.vault.readBinary(file);
			
			// Obsidian's HTMLElement and Node API: https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts
			
			let htmlStr = null;
			let isPlainHtml = false; // plain text .html/.htm file, eligible for form state persistence

			if( this.settings.mhtmlSupport && (MHTML_FILE_EXTENSIONS.indexOf(file.extension) >= 0) ) {
				// Support MHTML, Feature request #19
				const { data, title, favicons } = await convert(new Uint8Array(contents));
				htmlStr = data;
			} else {
				try {
					// the HTML file made by SingleFileZ
					globalThis.zip = zip;
					const { docContent } = await extract(new Blob([new Uint8Array(contents)]), { noBlobURL: true });

					htmlStr = docContent;
				} catch {
					// the HTML file not made by SingleFileZ
					const decoder = new TextDecoder();
					htmlStr = decoder.decode(contents); // decode with UTF8
					isPlainHtml = true;
				}
			}
			
			// https://github.com/nefe/number-precision
			NP.enableBoundaryChecking(false); // default param is true
			
			let parser = new DOMParser();
			this.mainView = this.contentEl.createDiv();
			if( this.app.isMobile ) // mobile devices need different style (issue #37)
				this.mainView.setAttribute( "style", "display: flex; flex-direction: column; height: 100dvh !important; padding: 0; overflow: hidden !important;" );
			else
				this.mainView.setAttribute( "style", "display: flex; flex-direction: column; height: 100%; padding: 0;" );
			//this.mainView.insertAdjacentHTML( 'beforeend', MAINVIEW_HTML ); // direct assign safe HTML code, the Obsidian team does not allow this operation
			let mainViewEl = parser.parseFromString( MAINVIEW_HTML, 'text/html' );
			this.mainView.appendChild( mainViewEl.body.childNodes[0] ); // append document-search-container
			this.mainView.appendChild( mainViewEl.body.childNodes[1] ); // append iframe
			const searchBar = this.mainView.querySelector( "#ohpSearchBar" );
			const iframe = this.mainView.querySelector( "#ohpIframe" );
			const baseHref = getHtmlBaseHref( this.app, file );
			
			let dom = null, applyAnchorFix = true;
			switch( this.settings.opMode ) {
				case HtmlPluginOpMode.Balance:
					dom = parser.parseFromString( htmlStr, 'text/html' );
					ensureBaseHref( dom, baseHref );
					await removeScriptTagsAndExtScripts( dom );
					await sanitizeAndApplyPatches( dom );
					await restoreStateBySettings( dom, this.settings );
					//iframe.sandbox = "allow-forms allow-modals allow-pointer-lock allow-popups allow-presentation allow-top-navigation-by-user-activation";
					iframe.csp = "script-src 'none'; require-trusted-types-for 'script'; object-src 'none'; frame-src https: http: mediastream: blob:;";
					iframe.srcdoc = NO_SCRIPT_CSP_META + dom.documentElement.outerHTML;
					break;
				
				case HtmlPluginOpMode.LowRestricted:
					dom = parser.parseFromString( htmlStr, 'text/html' );
					ensureBaseHref( dom, baseHref );
					await removeScriptTagsAndExtScripts( dom );
					await restoreStateBySettings( dom, this.settings );
					iframe.srcdoc = dom.documentElement.outerHTML;
					break;
				
				case HtmlPluginOpMode.Unrestricted:
					iframe.srcdoc = injectBaseHrefToHtml( htmlStr, baseHref );
					break;
				
				case HtmlPluginOpMode.HighRestricted:
					const purifier = DOMPurify();
					purifier.addHook( 'afterSanitizeAttributes' , ohpAfterSanitizeAttributes ); // disable some elements to avoid XSS attacks
					const cleanHtmlHR = purifier.sanitize( injectBaseHrefToHtml(htmlStr, baseHref), hrModeConfig );
					// iframe.sandbox = "allow-forms allow-modals allow-pointer-lock allow-popups allow-presentation allow-top-navigation-by-user-activation";
					iframe.csp = HIGH_RESTRICTED_CSP;
					iframe.srcdoc = HIGH_RESTRICTED_CSP_META + cleanHtmlHR;
					break;
									
				case HtmlPluginOpMode.Text:
					const cleanHtmlText = DOMPurify().sanitize( injectBaseHrefToHtml(htmlStr, baseHref), textModeConfig );
					iframe.sandbox = "allow-same-origin";
					iframe.csp = "default-src 'none'; script-src 'none'; object-src 'none'; frame-src 'none'; font-src 'self' data:; img-src 'none'; style-src 'unsafe-inline'; media-src 'none'; ";
					iframe.srcdoc = cleanHtmlText;
					applyAnchorFix = false
					break;
			}
				
			iframe.mainView = this.mainView;
			this.mainView.app = this.app;
			this.mainView.settings = this.settings;
			this.mainView.searchBar = searchBar;
			this.mainView.iframe = iframe;
			this.mainView.file = file;
			this.mainView.formStateEligible = isPlainHtml && this.settings.saveFormState
				&& this.settings.opMode !== HtmlPluginOpMode.HighRestricted
				&& this.settings.opMode !== HtmlPluginOpMode.Text;
			// let the file watcher know which content we wrote ourselves, so that
			// form state saves do not look like an external modification
			this.mainView.onSelfWrite = (text: string) => this.watcher?.noteSelfWrite( text );
			// restore the scroll position when this load is a reload after a file change
			this.mainView.pendingScrollY = this.pendingScrollY;
			this.pendingScrollY = 0;
			this.setupExternalChangeWatcher( file, isPlainHtml );
			iframe.onload = async function() {
				if( applyAnchorFix ) {
					// fix some behaviors for consistency with Shadow DOM and Obsidian
					applyUserInteractivePatches( iframe.contentDocument );
					await modifyAnchorTarget( iframe.contentDocument );
					iframe.contentWindow.addEventListener( 'click', sdFixAnchorClickHandler );
				}

				await restoreStateBySettings( iframe.contentWindow.document, iframe.mainView.settings );
				buildUserInteractiveFacilities( iframe.mainView );

				if( iframe.mainView.formStateEligible )
					await setupFormStatePersistence( iframe.mainView );

				if( iframe.mainView.pendingScrollY > 0 )
					iframe.contentWindow.scrollTo( 0, iframe.mainView.pendingScrollY );

				// bubble iframe's 'keydown' event to parent (issue #16)
				iframe.contentWindow.addEventListener( 'keydown', (evt) => {
					iframe.dispatchEvent( new evt.constructor(evt.type, evt) );
				}, false );

				// Workaround: install a fake instanceOf() for Obsidian's app.js to avoid TypeError exception  (issue #33)
				iframe.contentWindow.document.body.instanceOf = (typeObject) => { return false; };

				// some extra methods for Mobile devices (issue #37)
				if( iframe.mainView.app.isMobile )
					applyMobileMethods( iframe );
			};
			
			dispatchEvent(new CustomEvent("DOMContentLoaded"));
		
		} catch (error) {
			showError(error);
		}
	}

	onunload(): void {
		this.watcher?.dispose();
		this.watcher = null;
	}

	async onUnloadFile(file: TFile): Promise<void> {
		this.watcher?.dispose();
		this.watcher = null;

		// write out pending form state before the file view goes away
		const mv = this.mainView as any;
		if( mv && mv.flushFormState ) {
			try {
				await mv.flushFormState();
			} catch {}
		}
		return super.onUnloadFile(file);
	}

	// watch the opened file and reload the view when it is modified outside of it
	private setupExternalChangeWatcher( file: TFile, isPlainHtml: boolean ): void {
		this.watcher?.dispose();
		this.watcher = createExternalChangeWatcher( {
			// only plain HTML files can be self-written by the form state feature,
			// so only those need the self-write comparison
			readFile: isPlainHtml ? () => this.app.vault.read(file) : null,
			onReload: () => this.reloadFile(),
		} );

		if( this.watcherRegistered )
			return;

		// registered once per view; Obsidian detaches it when the view is unloaded
		this.watcherRegistered = true;
		this.registerEvent( this.app.vault.on( 'modify', (modified: TAbstractFile) => {
			if( !this.settings.autoReloadOnChange || !this.file )
				return;
			if( !(modified instanceof TFile) || modified.path !== this.file.path )
				return;

			this.watcher?.handleModify();
		} ) );
	}

	private async reloadFile(): Promise<void> {
		const file = this.file;
		if( !file )
			return;

		const mv = this.mainView as any;
		// the file on disk is newer than our in-memory form state, so drop the
		// pending write instead of flushing it over the external change
		if( mv && mv.cancelFormState )
			mv.cancelFormState();

		try {
			this.pendingScrollY = mv?.iframe?.contentWindow?.scrollY || 0;
		} catch {
			this.pendingScrollY = 0;
		}

		await this.onLoadFile( file );
	}

	// F5 / "Reload file" - reload on demand
	reloadFileOnDemand(): void {
		this.reloadFile();
	}
	
	onPaneMenu(menu: Menu, source: 'more-options' | 'tab-header' | string): void {
		if( source !== 'more-options' ) // only handle 'more-options' onMoreOptionsMenu()
			return;

		menu.addItem((item) => {
			item
				.setTitle( i18next.t("interface.menu.find") )
				.setIcon( "lucide-search" )
				.onClick(async () => {
					this.mainView.openSearch();
				} );
		});
		menu.addItem((item) => {
			item
				.setTitle( i18next.t("commands.zoom-in") )
				.setIcon( "plus-with-circle" )
				.onClick( async () => {
					 this.mainView.ZoomIn();
				} );
		});
		menu.addItem((item) => {
			item
				.setTitle( i18next.t("commands.zoom-out") )
				.setIcon( "minus-with-circle" )
				.onClick( async () => {
					 this.mainView.ZoomOut();
				} );
		});
		menu.addItem((item) => {
			item
				.setTitle( i18next.t("commands.reset-zoom") )
				.setIcon( "reset" )
				.onClick( async () => {
					 this.mainView.ResetZoom();
				} );
		});
		
		menu.addSeparator();
		super.onPaneMenu(menu, source);
	}

	canAcceptExtension(extension: string) {
		return HTML_FILE_EXTENSIONS.includes(extension);
	}

	getViewType() {
		return VIEW_TYPE_HTML;
	}

	getIcon() {
		// built-in icons list: https://forum.obsidian.md/t/list-of-available-icons-for-component-seticon/16332
		return "code-glyph";  // </>
	}
}

function getHtmlBaseHref(app: App, file: TFile): string {
	try {
		const resourcePath = app?.vault?.getResourcePath(file);
		return resourcePath || "";
	} catch {
		return "";
	}
}

function ensureBaseHref(doc: Document, baseHref: string): void {
	if( !doc?.head || !baseHref ) return;
	let baseElm = doc.querySelector("base");
	if( !baseElm ) {
		baseElm = doc.createElement("base");
		doc.head.prepend(baseElm);
	}
	baseElm.setAttribute("href", baseHref);
}

function injectBaseHrefToHtml(htmlStr: string, baseHref: string): string {
	if( !htmlStr || !baseHref ) return htmlStr;
	try {
		const doc = (new DOMParser()).parseFromString( htmlStr, "text/html" );
		ensureBaseHref( doc, baseHref );
		return doc.documentElement.outerHTML;
	} catch {
		return htmlStr;
	}
}

export async function showError(e: Error | any): Promise<void> {
	const notice = new Notice("", 8000);
	// @ts-ignore
	notice.messageEl.createEl('strong', { text: 'HTML Reader error' });
	notice.messageEl.createDiv({ text: `${e.message}` });
}

// while clicking, fix internal links(in-page anchor) replaced by Shadow Root and IFrame at runtime
function sdFixAnchorClickHandler( evt ) {
	
	const aElm = evt.composedPath().find( elm => elm.nodeName === 'A' );
	const regex = /href\s*=\s*['"]\s*#/igm; // Regex for checking <a href="#xxx">
	
	// ignore non-internal link
	if( !aElm || !aElm.href || !regex.test(aElm.outerHTML) )
		return;
	
	const rootNode = aElm.getRootNode();
	if( !aElm.hash || aElm.hash.length <= 1 ) {
		// aElm.hash may be empty when hash == "#"
		if( rootNode.location )
			rootNode.location.hash = '#';
		else
			rootNode.scrollTop = 0;
	} else {
		const idInternal = decodeURIComponent( aElm.hash.slice(1) );
		const targetElm = rootNode.getElementById( idInternal );
		if( targetElm ) {
			if( rootNode.location ) {
				rootNode.location.hash = idInternal;
			} else {
				// this method could not trigger the :target CSS pseudo-class event
				targetElm.scrollIntoView();
			}
		}
	}
	
	evt.preventDefault();
}

// for High Restricted Mode HtmlPluginOpMode.HighRestricted DOMPurify
function ohpAfterSanitizeAttributes( node ) {
	if( !node.nodeName )
		return;
		
	switch(node.nodeName) {
		case 'INPUT':
		case 'BUTTON':
		case 'TEXTAREA':
		case 'SELECT':
		case 'OPTION':
			node.setAttribute('readOnly', 'true');
			node.setAttribute('disabled', 'disabled');
			break;
			
		case 'IFRAME':
			// force apply all restrictions
			node.setAttribute('sandbox', '');
			break;
	}
}

// The iframe 'csp' attribute only works in Chromium, so WebKit (iOS/iPadOS) ignores it.
// A <meta> policy works in every engine. It goes in front of the document, where the
// HTML parser puts it first in <head>, before any content of the opened file.
const NO_SCRIPT_CSP_META = `<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'">`;

// High Restricted mode needs its whole policy in the page, not only the script part.
const HIGH_RESTRICTED_CSP = "default-src 'none'; script-src 'none'; object-src 'none'; frame-src https: http: mediastream: blob:; font-src 'self' data:; img-src 'self' data:; style-src 'unsafe-inline'; media-src 'self' data:; ";
const HIGH_RESTRICTED_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${HIGH_RESTRICTED_CSP}">`;

const URL_ATTRS = [ 'href', 'xlink:href', 'src', 'action', 'data' ];
const SVG_ANIMATION_VALUE_ATTRS = [ 'values', 'from', 'to', 'by' ];

// data: URLs are fine for images, fonts and styles, but not where they open a new document
const DOCUMENT_URL_TAGS = [ 'a', 'area', 'form', 'frame', 'embed', 'object' ];

function isScriptUrlAttribute( tagName: string, name: string, value: string ): boolean {
	// browsers ignore control characters and whitespace in front of and inside the scheme
	const url = Array.from( value ).filter( ch => ch > ' ' ).join( '' ).toLowerCase();
	if( URL_ATTRS.includes(name) )
		return url.startsWith( 'javascript:' ) || url.startsWith( 'vbscript:' )
			|| ( url.startsWith('data:') && DOCUMENT_URL_TAGS.includes(tagName) );
	// <animate> and <set> can write any of their values into an href
	return SVG_ANIMATION_VALUE_ATTRS.includes(name)
		&& [ 'javascript:', 'vbscript:', 'data:' ].some( scheme => url.includes(scheme) );
}

// for Balance Mode HtmlPluginOpMode.Balance
async function sanitizeAndApplyPatches( doc: HTMLDocument ): Promise<void> {
	for( const elm of doc.all ) {
		let illSet = new Set<string>();
		for( const attr of elm.attributes ) {
			// BM_ALLOWED_ATTRS is lowercase, but the HTML parser keeps SVG attribute names
			// camelCase (viewBox, refX, markerWidth), so compare in lowercase.
			const lowerName = attr.name.toLowerCase();
			
			// Exact entries first, so hyphenated ones such as 'text-anchor' or 'stroke-width'
			// match; the 'prefix-*' wildcard alone never matched them. 'http-equiv' stays
			// removed as before, otherwise <meta http-equiv="refresh"> could redirect the view.
			let allowed = (lowerName !== 'http-equiv') && BM_ALLOWED_ATTRS.contains( lowerName );
			if( !allowed && lowerName.indexOf('-') > 0 )
				allowed = BM_ALLOWED_ATTRS.contains( `${lowerName.split('-')[0]}-*` );

			// HTML anchors and iframes get their own handling below
			if( allowed && !(elm instanceof HTMLAnchorElement) && !(elm instanceof HTMLIFrameElement)
				&& isScriptUrlAttribute( elm instanceof HTMLFormElement ? 'form' : elm.tagName.toLowerCase(), lowerName, attr.value ) )
				allowed = false;
				
			if( !allowed && !illSet.has(attr.name) )
				illSet.add( attr.name );
		}
		
		for( const attrName of illSet ) {
			elm.removeAttribute( attrName );
		}
		
		if( elm instanceof HTMLAnchorElement ) {
			// ESLint
			/*			
			if( elm.target === '_blank') {
				if( !elm.rel.contains('noopener') )
					elm.rel += ' noopener';
				if( !elm.rel.contains('noreferrer') )
					elm.rel += ' noreferrer';
			}
			*/
			
			// avoid XSS attack
			if( elm.href && elm.protocol.contains("javascript:") ) {
				elm.setAttribute( 'href', 'javascript:void(0)' );
				elm.setAttribute( 'style', 'cursor: default;' );
			}
		} else if( elm instanceof HTMLInputElement ) {
			// This is ignored if the value of the type attribute is hidden, range, color, checkbox, radio, file, or a button type.
			elm.readOnly = true;
		} else if( elm instanceof HTMLTextAreaElement ) {
			elm.setAttribute( 'disabled', 'disabled' );
		} else if( elm instanceof HTMLIFrameElement ) {
			if( elm.src && elm.src !== "about:blank" ) {
				// avoid XSS attack
				try {
					let url = new URL( elm.src );
					if( url.protocol.contains("javascript:") )
						elm.removeAttribute( 'src' );
				} catch {
					elm.removeAttribute( 'src' );
				}
			}
			
			// force apply all restrictions
			elm.setAttribute( 'sandbox', '' );
		}
	}
}

function applyUserInteractivePatches( doc: HTMLDocument ) {
	if( !doc.body.style ) {
		doc.body.setAttribute( 'style', "overflow-x: auto; overflow-y: auto; user-select: text; max-width: 100%; word-wrap: break-word;" );
		return;
	}
	
	// avoid some HTML files unable to scroll, only when 'overflow' is not set
	if( doc.body.style.overflow === '' ) {
		doc.body.style.overflowX = 'auto';
		doc.body.style.overflowY = 'auto';
	}
	// avoid horizontal overflow on any element
	if( doc.body.style.maxWidth === '' )
		doc.body.style.maxWidth = '100%';
	// avoid some HTML files unable to select text, only when 'user-select' is not set
	if( doc.body.style.userSelect === '' )
		doc.body.style.userSelect = 'text';
	
	// also constrain html root element
	//if( doc.documentElement.style.overflowX === '' )
	//	doc.documentElement.style.overflowX = 'hidden';
}

async function removeScriptTagsAndExtScripts( doc: HTMLDocument ): Promise<void> {
	let allNodes = doc.querySelectorAll( 'script' );
	for( var node of allNodes ) {
		// keep the inert JSON form state block (it is not executable)
		if( node.id === OHP_STATE_ID && node.getAttribute('type') === 'application/json' )
			continue;
		node.parentNode.removeChild( node );
	}
	
	// DOMParser and the iframe parse <noscript> content differently, so the sanitizer can't
	// judge it reliably. The iframe never shows <noscript> content, so nothing visible is lost.
	for( const node of Array.from( doc.querySelectorAll('noscript') ) )
		node.remove();

	allNodes = doc.querySelectorAll( 'link' );
	for( var node of allNodes ) {
		if( !node.rel )
			continue;
		
		if( node.rel.contains('script') )
			node.parentNode.removeChild( node );
		else if( node.rel.contains('preload') && node.as && node.as.contains('script') )
			node.parentNode.removeChild( node );
	}
}

async function modifyAnchorTarget( doc: HTMLDocument ): Promise<void> {
	let baseElm = doc.querySelector( 'base' );
	if( !baseElm ) {
		baseElm = doc.createElement( 'base' );
		doc.head.appendChild( baseElm );
	}
	
	// force modify <base>'s target to "_blank" for IFrame
	baseElm.target = "_blank";
		
	const regex = /href\s*=\s*['"]\s*#/igm; // Regex for checking <a href="#xxx">
	// force modify <a>'s target to "_blank" for IFrame
	const aElms = doc.querySelectorAll( 'a' );
	for( const aElm of aElms ) {
		if( aElm.target === '_self' )
			aElm.target = '_blank';
			
		if( !aElm.href )
			continue;
			
		// internal links are prefix with follow:
		// 1. app://obsidian.md/index.html#xxxxx at Desktop version of Obsidian
		// 2. http://localhost/#xxxxx at Mobile version of Obsidian
		if( !regex.test(aElm.outerHTML) ) {
			// external links
			if( !aElm.rel ) {
				aElm.rel = "noopener noreferrer";
			} else {
				if( !aElm.rel.contains('noopener') )
					aElm.rel += ' noopener';
				if( !aElm.rel.contains('noreferrer') )
					aElm.rel += ' noreferrer';
			}

			// Open a relative file in new Tab, Feature Request #27
			// TODO: specific file formats?
			// TODO: check if the href is a relative resource
			aElm.addEventListener( 'click', (evt: KeyboardEvent | MouseEvent) => {
				if( evt.ctrlKey ) {
					evt.preventDefault();
					app.workspace.openLinkText( aElm.getAttribute('href'), '', true );
				}
			});
		}
	}
}

async function restoreStateBySettings( doc: HTMLDocument, settings: HtmlPluginSettings ): Promise<void> {
	// all[0] ==> <html>
	doc.all[0].style.transformOrigin = "left top"; // CSS transform-origin
	doc.all[0].style.transform = `scale(${settings.zoomValue})`;
	
	if( settings.bgColorEnabled ) {
		doc.body.setAttribute( "bgColor", settings.bgColor );
		doc.body.style.backgroundColor = settings.bgColor;
	}
}

// ----- Auto reload on external file change (fork feature) -----
// Reloads the view when the opened file is modified outside of it. Writes made by
// the form state persistence feature are recognized by content and ignored, so
// saving form state never triggers a reload loop.

export const RELOAD_DEBOUNCE_MS = 300;

export interface ExternalChangeWatcher {
	noteSelfWrite( text: string ): void;
	handleModify(): void;
	dispose(): void;
}

export function createExternalChangeWatcher( opts: {
	readFile: (() => Promise<string>) | null,
	onReload: () => void | Promise<void>,
	delay?: number,
} ): ExternalChangeWatcher {
	const delay = opts.delay ?? RELOAD_DEBOUNCE_MS;
	let timer = 0;
	let lastSelfWrittenText: string | null = null;
	let disposed = false;

	const reload = async () => {
		timer = 0;
		if( disposed )
			return;

		// a self-written file has the very content we wrote last, so comparing the
		// content is race-free - unlike comparing timestamps
		if( lastSelfWrittenText !== null && opts.readFile ) {
			try {
				if( (await opts.readFile()) === lastSelfWrittenText )
					return; // our own form state write, not an external change
			} catch {
				// unreadable - fall through and reload anyway
			}
		}

		if( !disposed )
			await opts.onReload();
	};

	return {
		noteSelfWrite: (text: string) => {
			lastSelfWrittenText = text;
		},
		// external editors and sync often write a file in several steps,
		// so coalesce bursts of events into a single reload
		handleModify: () => {
			if( disposed )
				return;
			if( timer )
				window.clearTimeout( timer );
			timer = window.setTimeout( reload, delay );
		},
		dispose: () => {
			disposed = true;
			if( timer ) {
				window.clearTimeout( timer );
				timer = 0;
			}
		},
	};
}

// ----- Form state persistence (fork feature) -----
// Stores current values of form elements as an inert JSON <script> block inside
// the HTML file itself, and restores + re-dispatches events on next open.

const OHP_STATE_ID = "ohp-form-state";
const OHP_STATE_RE = /<script type="application\/json" id="ohp-form-state">[\s\S]*?<\/script>/i;

function ohpFormStateKey( elm: any, idx: number ): string {
	return elm.id ? `#${elm.id}` : `@${idx}`;
}

function collectFormState( doc: any ): Record<string, any> {
	const state: Record<string, any> = {};
	const elms = doc.querySelectorAll( 'input, textarea, select' );
	for( let idx = 0; idx < elms.length; ++idx ) {
		const elm = elms[idx];
		const key = ohpFormStateKey( elm, idx );
		// NOTE: cross-realm elements (iframe) - use tagName instead of instanceof
		switch( elm.tagName ) {
			case 'INPUT': {
				const type = (elm.getAttribute('type') || 'text').toLowerCase();
				// never persist passwords/files; hidden inputs are script-managed
				if( type === 'password' || type === 'file' || type === 'hidden' )
					break;
				if( type === 'checkbox' || type === 'radio' )
					state[key] = { c: !!elm.checked };
				else
					state[key] = { v: elm.value };
				break;
			}
			case 'TEXTAREA':
				state[key] = { v: elm.value };
				break;
			case 'SELECT':
				if( elm.multiple )
					state[key] = { m: Array.prototype.map.call(elm.selectedOptions, (o: any) => o.value) };
				else
					state[key] = { v: elm.value };
				break;
		}
	}
	return state;
}

function restoreFormState( doc: any, state: Record<string, any> ): void {
	if( !state )
		return;

	const win = doc.defaultView;
	const elms = doc.querySelectorAll( 'input, textarea, select' );
	for( let idx = 0; idx < elms.length; ++idx ) {
		const elm = elms[idx];
		const entry = state[ ohpFormStateKey(elm, idx) ];
		if( !entry )
			continue;

		let changed = false;
		if( ('c' in entry) && elm.tagName === 'INPUT' ) {
			if( elm.checked !== entry.c ) {
				elm.checked = entry.c;
				changed = true;
			}
		} else if( ('m' in entry) && elm.tagName === 'SELECT' ) {
			for( const opt of elm.options ) {
				const sel = entry.m.indexOf( opt.value ) >= 0;
				if( opt.selected !== sel ) {
					opt.selected = sel;
					changed = true;
				}
			}
		} else if( 'v' in entry ) {
			if( elm.value !== entry.v ) {
				elm.value = entry.v;
				changed = true;
			}
		}

		if( changed ) {
			// let the page's own scripts react to the restored values
			elm.dispatchEvent( new win.Event('input', { bubbles: true }) );
			elm.dispatchEvent( new win.Event('change', { bubbles: true }) );
		}
	}
}

async function setupFormStatePersistence( mainView: any ): Promise<void> {
	const iframe = mainView.iframe;
	const doc = iframe.contentDocument || iframe.contentWindow?.document;
	const app = mainView.app;
	const file = mainView.file;
	if( !doc || !app || !file )
		return;

	// restore previously saved state; the JSON block is part of the HTML file,
	// so it is already present in the iframe's DOM
	const stateElm = doc.getElementById( OHP_STATE_ID );
	if( stateElm ) {
		// give the page's scripts a moment to finish initialization
		await new Promise( (resolve) => setTimeout(resolve, 150) );
		try {
			restoreFormState( doc, JSON.parse(stateElm.textContent) );
		} catch (e) {
			console.warn( 'HTML Reader: could not restore form state', e );
		}
	}

	let saveTimer = 0;
	let lastSavedJson: string | null = null;
	const saveNow = async () => {
		saveTimer = 0;
		try {
			const json = JSON.stringify( collectFormState(doc) ).replace( /</g, '\\u003c' );
			if( json === lastSavedJson )
				return;

			const block = `<script type="application/json" id="${OHP_STATE_ID}">${json}</script>`;
			const text = await app.vault.read( file );
			let newText: string;
			if( OHP_STATE_RE.test(text) )
				newText = text.replace( OHP_STATE_RE, () => block );
			else if( /<\/body>/i.test(text) )
				newText = text.replace( /<\/body>/i, () => `${block}\n</body>` );
			else
				newText = `${text}\n${block}`;

			if( newText !== text ) {
				// tell the file watcher what we wrote, so this modification is not
				// mistaken for an external change and does not trigger a reload
				if( mainView.onSelfWrite )
					mainView.onSelfWrite( newText );
				await app.vault.modify( file, newText );
			}
			lastSavedJson = json;
		} catch (e) {
			console.warn( 'HTML Reader: could not save form state', e );
		}
	};
	const schedule = () => {
		if( saveTimer )
			window.clearTimeout( saveTimer );
		saveTimer = window.setTimeout( saveNow, 1000 );
	};

	// listeners are attached after restore, so restoring does not re-trigger a save
	doc.addEventListener( 'input', schedule, true );
	doc.addEventListener( 'change', schedule, true );

	mainView.flushFormState = async () => {
		if( saveTimer ) {
			window.clearTimeout( saveTimer );
			saveTimer = 0;
			await saveNow();
		}
	};

	// drop a pending save without writing it - used when the file changed on disk
	// and our in-memory state is stale
	mainView.cancelFormState = () => {
		if( saveTimer ) {
			window.clearTimeout( saveTimer );
			saveTimer = 0;
		}
	};
}

function isUnselectableElement( elm: HTMLElement ): boolean {
	var style = getComputedStyle(elm);
	return ((style.display === 'none') || (elm.offsetWidth === 0))
}

let isAppleSys = isMacPlatform() || isIosPlatform();
function mapNativeHotkeys( app: App, cmdId: string ): Hotkey[] {
	const appAny = app as App & { hotkeyManager?: any };
	const manager = appAny.hotkeyManager;
	let ohks = manager?.getHotkeys?.(cmdId) || manager?.getDefaultHotkeys?.(cmdId);

	const nhks: Hotkey[] = [];
	if( !ohks || ohks.length <= 0 )
		return nhks;
		
	const nhksNoMod: Hotkey[] = [];
	for( let ohk of ohks ) {
		const hk = new Hotkey();
		hk.key = ohk.key;
		hk.modifiers = [];
		if( ohk.modifiers && ohk.modifiers.length > 0 ) {
			for( let mod of ohk.modifiers ) {
				if( mod === 'Mod' ) {
					// replace Obsidian's Mod modifier string to native platform's modifier
					hk.modifiers.push( isAppleSys ? 'Meta' : 'Ctrl' );
				} else {
					hk.modifiers.push( mod );
				}
			}
			nhks.push( hk );
		} else {
			nhksNoMod.push( hk );
		}
	}
	
	return nhks.concat(nhksNoMod); 
}

function checkHotkeyModifier( modifiers: Modifier[], evt: KeyboardEvent | MouseEvent ): boolean {
	if( !modifiers || modifiers.length <= 0 )
		return true;
	
	// https://developer.mozilla.org/en-US/docs/Web/API/KeyboardEvent/getModifierState
	// https://w3c.github.io/uievents-key/#keys-modifier
	// https://github.com/obsidianmd/obsidian-api/blob/bceb489fc25ceba5973119d6e57759d64850f90d/obsidian.d.ts#L2498
	for( let mod of modifiers ) {
		switch( mod ) {
			case 'Ctrl': // Ctrl = Ctrl key for every OS
				if( !evt.ctrlKey )
					return false;
				break;
			case 'Meta': // Meta = Cmd on MacOS and Win key on other OS
				// This key value is used for the "Windows Logo" key and the Apple Command or ⌘ key. 
				if( !evt.metaKey )
					return false;
				break;
			case 'Shift':
				if( !evt.shiftKey )
					return false;
				break;
			case 'Alt':
				if( !evt.altKey ) // This key value is also used for the Apple Option key. 
					return false;
				break;
			case 'Mod': // Mod = Cmd on MacOS/iOS/iPadOS and Ctrl on other OS
				if( isAppleSys ? !evt.metaKey : !evt.ctrlKey)
					return false;
				break;
		}
	}
	return true;
}

async function buildUserInteractiveFacilities( mainView: HTMLElement ): Promise<void> {
	const searchBar: HTMLElement = mainView.searchBar;
	const iframe: HTMLElement = mainView.iframe;
	const settings: HtmlPluginSettings = mainView.settings;
	
	let isSearchBarVisible: boolean = false, hltAllNodes: boolean = false;
	let curText: string;
	let curIndex: number = -1;
	
	const allMatched = []; // array of array of mark element(s)
	const tmpMatched = []; // array of temp. mark elements for combining later
	const mark = new Mark( iframe.contentWindow.document.body );
	const addMatched = (node) => {
		if( isUnselectableElement(node.parentElement) )
			return;
		
		if( node.textContent && node.textContent.length != curText.length ) {
			if( tmpMatched.length <= 0 ) {
				tmpMatched.push( new Array(node) );
				return;
			}
			
			// check existed tmpMatched array
			let tmpText = "";
			for( let idx = 0; idx < tmpMatched.length; ++idx ) {
				tmpText += tmpMatched[idx].textContent;
				let tmpText2 = tmpText + node.textContent;
				if( tmpText2.length === curText.length ) {
					if( tmpText2.toLowerCase() === curText ) {
						// found all matched elements, then put them to allMatched
						let tmpMA = [];
						for( let i = 0; i <= idx; ++i )
							tmpMA.push( tmpMatched[i] );
							
						tmpMA.push( node );
						allMatched.push( tmpMA );
					} 
					
					// remove compared elements
					for( let i = 0; i <= idx; ++i )
						tmpMatched.shift();
					break;
				}
			}
		} else {
			allMatched.push( new Array(node) );
		}
	}
	const obsOpt = { 
		"element": "span",
		"className": `ohp-temp-search-class ${HIGHLIGHT_CLASS_NAME}`,
		"separateWordSearch": false,
		"acrossElements": true,
		"each" : addMatched
	};
	const tmpOpt = { 
		"element": "span",
		"className": `ohp-temp-search-class`,
		"separateWordSearch": false,
		"acrossElements": true,
		"each" : addMatched
	};
	
	const clearObsMark = (array) => {
		if( !array || array.length <= 0 ) 
			return;
		
		for( let elm of array ) {
			if( elm.classList.contains( HIGHLIGHT_CLASS_NAME ) )
				elm.classList.remove( HIGHLIGHT_CLASS_NAME );
				// elm.classList.toggle( HIGHLIGHT_CLASS_NAME );
		}
	};
	const setObsMark = (array) => {
		if( !array || array.length <= 0 ) 
			return;
			
		for( let elm of array ) {
			if( !elm.classList.contains( HIGHLIGHT_CLASS_NAME ) )
				elm.classList.add( HIGHLIGHT_CLASS_NAME );
		}
	};
	const clearAllMarks = (includeTags) => {
		if( includeTags ) {
			mark.unmark( obsOpt );
			mark.unmark( tmpOpt );
			hltAllNodes = false;
		} else {
			for( const elm of allMatched ) {
				clearObsMark( elm );
			}
		}
		hltAllNodes = false;
	};
	const setAllMarks = (includeObs) => {
		if( allMatched.length <= 0 ) {
			if( includeObs )
				mark.mark( curText, obsOpt );
			else
				mark.mark( curText, tmpOpt );
		} else if( includeObs ) {
			for( const elm of allMatched ) {
				setObsMark( elm );
			}
		}
		
		if( allMatched.length > 0 )
			hltAllNodes = true;
	};
	const toggleInputError = (showError) => {
		if( showError ) {
			clearAllMarks( true );
			if( !input.classList.contains( "mod-no-match" ) )
				input.classList.add( "mod-no-match" );
		} else {
			if( input.classList.contains( "mod-no-match" ) )
				input.classList.remove( "mod-no-match" );
		}
	};
	const findNext = () => {
		if( hltAllNodes )
			clearAllMarks( false );
			
		// no matched
		if( !curText || allMatched.length <= 0 )
			return;
		
		// unmark old node
		if( curIndex >= 0 && curIndex < allMatched.length )
			clearObsMark( allMatched[curIndex] );
		
		if( curIndex + 1 >= allMatched.length )
			curIndex = 0;
		else
			curIndex++;
			
		setObsMark( allMatched[curIndex] );
		(allMatched[curIndex])[0].scrollIntoView( { behavior: 'smooth', block: 'center' } );
	};
	const findPrev = () => {
		if( hltAllNodes )
			clearAllMarks( false );
		 
		// no matched
		if( !curText || allMatched.length <= 0 )
			return;
		
		// unmark old node
		if( curIndex >= 0 && curIndex < allMatched.length )
			clearObsMark( allMatched[curIndex] );
		
		if( curIndex - 1 < 0 )
			curIndex = allMatched.length - 1;
		else
			curIndex--;
		
		setObsMark( allMatched[curIndex] );
		(allMatched[curIndex])[0].scrollIntoView( { behavior: 'smooth', block: 'center' } );
	};
	
	// mark all searching text with tmpOpt/obsOpt
	const findAll = (text, markAll, selObj) => {
		clearAllMarks( true );
		
		allMatched.length = 0; // clear array to empty
		tmpMatched.length = 0;
		curText = text;
		if( markAll )
			mark.mark( curText, obsOpt );
		else 
			mark.mark( curText, tmpOpt );
			
		if( allMatched.length <= 0 ) {
			toggleInputError( true ); // found nothing
		} else {
			// update curIndex
			if( curIndex > allMatched.length )
				curIndex = allMatched.length - 1;
			else if( selObj && selObj.anchorNode ) {
				// select nearest element as curIndex
				const sibNode = selObj.anchorNode.nextElementSibling || selObj.anchorNode.parentElement;
				if( sibNode && sibNode.nodeName === 'SPAN' && sibNode.classList.contains('ohp-temp-search-class') ) {
					for( let idx = 0; idx < allMatched.length; ++idx ) {
						for( let node of allMatched[idx] ) {
							if( node.isSameNode(sibNode) ) { // found next node
								if( idx >= 1 )
									curIndex = idx - 1;
								else 
									curIndex = idx;
								return;
							}
						}
					}
				}
			}
		}
	};
	
	const checkAndUpdateMatches = () => {
		let newText = input.value.trim().toLowerCase();
		if( newText === curText )
			return;
		
		// newText !== curText, so update related bookkeeping data
		toggleInputError( false );
		if( !newText ) {
			// newText is null or an empty string
			clearAllMarks( true );
		} else {
			findAll( newText, false );
		}
		curText = newText;
	};
	
	const iframeDoc = iframe.contentDocument || iframe.contentWindow.document;
	iframe.contentWindow.focus();
	
	// add MenuItem polyfill methods
	mainView.openSearch = () => {
		searchBar.style.display = 'inherit'; // show Search box
		isSearchBarVisible = true;
		input.focus();
		
		let newText = curText;
		const selObj = iframe.contentWindow.getSelection();
		if( selObj ) // get selected text for newText
			newText = selObj.toString().trim().toLowerCase();
		
		let reIndex = false;
		if( newText && newText !== curText ) {
			findAll( newText, false, selObj );
			reIndex = true;
		}			
		
		if( !curText )
			return;
		
		input.value = curText;
		if( reIndex ) {
			// search new text
			findNext();
			return;
		}
		
		if( hltAllNodes ) {
			setAllMarks( true );
		} else if( curIndex >= 0 && curIndex < allMatched.length ) {
			setObsMark( allMatched[curIndex] );
			(allMatched[curIndex])[0].scrollIntoView( { behavior: 'smooth', block: 'center' } );
		}
	};
	mainView.ZoomIn = () => {
		settings.zoomValue = NP.plus( settings.zoomValue, 0.1 );
		iframeDoc.all[0].style.transform = `scale(${settings.zoomValue})`;
		iframe.contentWindow.focus();
	};
	mainView.ZoomOut = () => {
		let scaleValue = NP.minus( settings.zoomValue, 0.1 );
		if( scaleValue <= 0.1 )
			scaleValue = 0.1;
		settings.zoomValue = scaleValue;
		iframeDoc.all[0].style.transform = `scale(${settings.zoomValue})`;
		iframe.contentWindow.focus();
	};
	mainView.ResetZoom = () => {
		settings.zoomValue = 1.0;
		iframeDoc.all[0].style.transform = `scale(${settings.zoomValue})`;
		iframe.contentWindow.focus();
	};
	
	// build hotkeys from Obsidian's global hotkeys settings
	const hksSearch = mapNativeHotkeys( mainView.app, 'editor:open-search' );
	const hksZoomIn = mapNativeHotkeys( mainView.app, 'window:zoom-in' );
	const hksZoomOut = mapNativeHotkeys( mainView.app, 'window:zoom-out' );
	const hksResetZoom = mapNativeHotkeys( mainView.app, 'window:reset-zoom' );
	
	// add event handlers
	const input = searchBar.querySelector( '#ohpSearchInput' );
	input.addEventListener( 'keyup', (evt) => {
		if( (evt.altKey && evt.keyCode === 13) ) { // handle "select all" command when press Alt+Enter
			sall.click();
		}		
		else if( evt.keyCode === 13 ) { // when press Enter key then perform search next
			next.click();
		}
	} );
	const next = searchBar.querySelector( '#ohpSearchNext' );
	next.addEventListener( 'click', (evt) => {
		checkAndUpdateMatches();
		findNext();
	} );
	setIcon( next, 'lucide-arrow-down' );
	const prev = searchBar.querySelector( '#ohpSearchPrev' );
	prev.addEventListener( 'click', (evt) => {
		checkAndUpdateMatches();
		findPrev();
	} );
	setIcon( prev, 'lucide-arrow-up' );
	const sall = searchBar.querySelector( '#ohpSearchSelectAll' );
	sall.addEventListener( 'click', (evt) => {
		checkAndUpdateMatches();
		if( !curText ) {
			clearAllMarks( true );
		} else {
			setAllMarks( true );
		}
	} );
	setIcon( sall, 'lucide-text-select' );
	const exit = searchBar.querySelector( '#ohpSearchExit' );
	exit.addEventListener( 'click', (evt) => {
		// clear highlight marks, but keep curText and tmp class
		let preAllNodes = hltAllNodes;
		clearAllMarks( false );
		hltAllNodes = preAllNodes;
		
		searchBar.style.display = 'none'; // hide Search bar
		isSearchBarVisible = false;
		iframe.contentWindow.focus();
	} );
	setIcon( exit, 'lucide-x' );
	searchBar.addEventListener( 'keydown', (evt) => {
		if( evt.shiftKey && evt.keyCode === 114 ) {
			// search previous Shift+F3
			prev.click();
		}
		
		// else if( evt.keyCode === 114 ) {
		else if( evt.key === 'F3' ) {
			// search next F3
			next.click();
		}
		else if( evt.key === 'Escape' ) {
			// close search box
			exit.click();
		}
	} );
	
	iframe.contentWindow.addEventListener( 'keydown', (evt) => {
		if( evt.shiftKey && evt.keyCode === 114 ) {
			// search previous Shift+F3
			if( isSearchBarVisible )
				prev.click();
		}		
		else if( evt.altKey && evt.keyCode === 13 ) {
			// search select all Alt+Enter
			if( isSearchBarVisible )
				sall.click();
		}
		else if( evt.key === 'F3' ) {
			// search next F3
			if( isSearchBarVisible )
				next.click();
		}	
		else if( evt.key === 'F5' ) {
			// Refresh whole HTML page, Feature request #28
			//app.workspace.activeLeaf.rebuildView(); // OBSOLETE
			// NOTE: 'this' is not the view inside this handler, so go through mainView
			mainView.app.workspace.getActiveViewOfType(HtmlView)?.reloadFileOnDemand();
		}
		else if( evt.key === 'Escape' ) {
			// close search bar
			if( isSearchBarVisible )
				exit.click();
		}
		
		else {
			// ignore Mod keys
			switch( evt.key ) {
				case 'Control':
				case 'Meta':
				case 'Shift':
				case 'Alt':
					return;
			}
			
			const ek = evt.key.toUpperCase();
			// match other
			if( hksSearch && hksSearch.length > 0 ) {
				for( let hk of hksSearch ) {
					if( checkHotkeyModifier(hk.modifiers, evt) && ek === hk.key ) {
						evt.preventDefault();
						mainView.openSearch();
						return;
					}
				}
			}
			
			if( hksZoomIn && hksZoomIn.length > 0 ) {
				for( let hk of hksZoomIn ) {
					if( checkHotkeyModifier(hk.modifiers, evt) && ek === hk.key ) {
						evt.preventDefault();
						mainView.ZoomIn();
						return;
					}
				}
			}
			
			if( hksZoomOut && hksZoomOut.length > 0 ) {
				for( let hk of hksZoomOut ) {
					if( checkHotkeyModifier(hk.modifiers, evt) && ek === hk.key ) {
						evt.preventDefault();
						mainView.ZoomOut();
						return;
					}
				}
			}
			
			if( hksResetZoom && hksResetZoom.length > 0 ) {
				for( let hk of hksResetZoom ) {
					if( checkHotkeyModifier(hk.modifiers, evt) && evt.key === hk.key ) {
						evt.preventDefault();
						mainView.ResetZoom();
						return;
					}
				}
			}
		}
	});
	
	// insert HIGHLIGHT_STYLE into HTMLDocument
	let hlt_style = iframe.contentDocument.createElement( 'style' );
	hlt_style.textContent = HIGHLIGHT_STYLE;
	if( iframe.contentDocument.body.children.length > 0 )
		iframe.contentDocument.body.insertBefore( hlt_style, iframe.contentDocument.body.children[0] );
	else
		iframe.contentDocument.body.appendChild( hlt_style );


	if( !settings.zoomByWheelAndGesture )
		return;
		
	// settings.zoomByWheelAndGesture is enabled
	iframe.contentWindow.addEventListener( 'wheel', (evt) => {
		if( !evt.ctrlKey )
			return;
		
		evt.preventDefault(); // prevent scrolling page	
		
		const cy = evt.clientY, py = evt.pageY, delta = evt.deltaY;
		let origPy = NP.divide( py, settings.zoomValue );
		if( delta < 0 )
			mainView.ZoomIn();
		else if( delta > 0 )
			mainView.ZoomOut();
		
		if( py > cy ) {
			iframe.contentWindow.scroll( { top: NP.minus(NP.times(origPy, settings.zoomValue), cy), behavior: "auto",} );
		}
	}, { passive: false });
	
	// cal. distance between two touch points
	const getTouchDistance = (touches) => {
		const touch1 = touches[0];
		const touch2 = touches[1];
		const dx = NP.minus(touch1.clientX, touch2.clientX);
		const dy = NP.minus(touch1.clientY, touch2.clientY);
		return Math.sqrt(dx * dx + dy * dy);
	};
	
	// let pointX: number = 0, pointY: number = 0, mouseX: number, mouseY: number;
	let pinchStartDistance: number = 0, pinchPageY: number = 0, pinchClientY = 0;
	let touchMoving: number = 0;
	iframe.contentWindow.addEventListener( 'touchstart', (evt) => {
		// only handle two finger gesture
		if( evt.touches.length === 2 ) {
			evt.preventDefault(); // prevent touchstart event
			pinchStartDistance = getTouchDistance( evt.touches );
			// set pinch start page/client y
			pinchClientY = NP.divide( NP.plus(evt.touches[0].clientY, evt.touches[1].clientY), 2 );
			pinchPageY =  NP.divide( NP.plus(evt.touches[0].pageY, evt.touches[1].pageY), 2 );
		}
	}, { passive: false });
	
	iframe.contentWindow.addEventListener( 'touchmove', (evt) => {
		if( evt.touches.length !== 2 ) // TouchEvent
			return;
			
		if( evt.cancelable ) {
			evt.preventDefault();
			evt.stopPropagation();
		}
		if( touchMoving++ !== 3 )
			return;
		touchMoving++;
		
		const pinchDistance = getTouchDistance( evt.touches );
		const cy = pinchClientY, py = pinchPageY;
		let origPy = NP.divide( py, settings.zoomValue );
		if( pinchDistance > pinchStartDistance ) {
			mainView.ZoomIn();
		} else if( pinchDistance < pinchStartDistance ) {
			mainView.ZoomOut();
		}
		pinchStartDistance = pinchDistance;

		if( py > cy ) {
			pinchPageY = NP.times( origPy, settings.zoomValue );
			iframe.contentWindow.scroll( { top: NP.minus( pinchPageY, cy ), behavior: "auto", } );
		}
		
		touchMoving = 0;
	}, { passive: false });
}

function applyMobileMethods( iframe: HTMLElement )
{
	if( !iframe )
		return;

	const iframeDoc = iframe.contentDocument || iframe.contentWindow?.document;
	//const innerBody = iframeDoc.body;
	//const innerHtml = iframeDoc.documentElement;

	if( !iframeDoc )
		return;
	
	const settings = iframe.mainView.settings;

	// currently, only handle LowRestricted and Unrestricted modes
	switch( settings.opMode ) {
		case HtmlPluginOpMode.LowRestricted:
		case HtmlPluginOpMode.Unrestricted:
			break;
		default:
			return;
	}

	// listen focus in event of input elements: fix viewport problems
	iframeDoc.addEventListener( 'focusin', (evt) => {
		const target = evt.target as HTMLElement;
		if( target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) ) {
			// delay timer: scroll the input element to view-able area
			setTimeout( () => {
				target.scrollIntoView( { behavior: 'smooth', block: 'center' } );
				
				if( window.visualViewport ) {
					window.scrollTo( 0, 0 );
				}
			}, 300 );
		}
	}, true );

	// listen focus out event of input elements: scroll sync. with iframe and MainView
	iframeDoc.addEventListener( 'focusout', () => {
		setTimeout( () => {
			window.scrollTo( 0, 0 );
			iframeDoc.body.scrollTop = iframeDoc.body.scrollTop;
		}, 100 );
	}, true );
}

// https://github.com/obsidianmd/obsidian-api/blob/bceb489fc25ceba5973119d6e57759d64850f90d/obsidian.d.ts#LL1555C18-L1555C25
class Hotkey {
	// https://github.com/obsidianmd/obsidian-api/blob/bceb489fc25ceba5973119d6e57759d64850f90d/obsidian.d.ts#L2498
	public modifiers: Modifier[];
	public key: string;
}

const desktopAppAddr: string = "app://obsidian.md/index.html#";

// const HIGHLIGHT_CLASS_NAME: string = 'obsidian-search-match-highlight';
const HIGHLIGHT_CLASS_NAME: string = 'obsidian-search-match-mark'; // block mark for across elements
const MARK_CLASS_NAME: string = 'obsidian-search-match-mark'; // block mark for across elements

const MAINVIEW_HTML: string = `
<div class="document-search-container" style="display: none; border: none; width: 100%" width="100%" id="ohpSearchBar">
  <div class="document-search">
    <input class="document-search-input" type="search" placeholder="${i18next.t("editor.search.placeholder-find")}" id="ohpSearchInput">
    <div class="document-search-buttons">
      <button class="document-search-button" aria-label="${i18next.t("editor.search.label-previous")} ${isAppleSys ? "⇧F3" : "Shift + F3"}" aria-label-position="top" id="ohpSearchPrev"></button>
      <button class="document-search-button" aria-label="${i18next.t("editor.search.label-next")} F3" aria-label-position="top" id="ohpSearchNext"></button>
      <button class="document-search-button" aria-label="${i18next.t("editor.search.label-find-all")} ${isAppleSys ? "⌥Enter" : "Alt + Enter"}" aria-label-position="top" id="ohpSearchSelectAll"></button>
	  <span class="document-search-close-button" aria-label="${i18next.t("editor.search.label-exit-search")}" aria-label-position="top" id="ohpSearchExit"></span>
    </div>
  </div>
</div>

<iframe style="border: none; flex-grow: 1; height: 100%; width: 100%; min-width: 0; overflow-x: auto; overflow-y: auto;" loading="eager" margin="0" padding="0" width="100%" height="100%" id="ohpIframe">
</iframe>
`;

const HIGHLIGHT_STYLE: string = `

  span.obsidian-search-match-highlight {
    box-shadow: 0 0 0px 3px hsl(254, 80%, 68%);
    mix-blend-mode: darken;
	border-radius: 2px;
  }
  span.obsidian-search-match-mark {
    background-color: mark;
    color: marktext;
	border-radius: 2px;
  }

`;

// https://github.com/cure53/DOMPurify
// https://github.com/DefinitelyTyped/DefinitelyTyped/blob/master/types/dompurify/index.d.ts
// for Text Mode HtmlPluginOpMode.Text
const textModeConfig = {
	WHOLE_DOCUMENT: true,
	
	// Default TAGs ATTRIBUTEs allow list & blocklist https://github.com/cure53/DOMPurify/wiki/Default-TAGs-ATTRIBUTEs-allow-list-&-blocklist
	// allowed tags https://github.com/cure53/DOMPurify/blob/main/src/tags.js
	
	ADD_TAGS: [ 'meta', 'noscript', 'slot' ],
	FORBID_TAGS: [ 'a', 'area', 'audio', 'button', 'canvas', 'datalist', 'img', 'input', 'map', 'menu', 'menuitem', 'nobr', 'object', 'picture', 'source', 'style', 'textarea', 'track', 'video',
		// 'svg',
	],
	
	// allowed attributes https://github.com/cure53/DOMPurify/blob/main/src/attrs.js

	ADD_ATTR: [ 'target', 'charset', 'contenteditable', 'dirname', 'http-equiv', 'sandbox', 'wrap', 'shadowroot', ],
	FORBID_ATTR: [ 'accept', 'action', 'autopictureinpicture', 'autoplay', 'background', 'capture', 'controls', 'controlslist', 'crossorigin', 'decoding', 'default', 'download', 'href', 'hreflang', 'inputmode', 'integrity', 'ismap', 'loop', 'media', 'method', 'novalidate', 'pattern', 'playsinline', 'poster', 'preload', 'spellcheck', 'shape', 'sizes', 'src', 'style', 'type', 'usemap', ],
	
	CUSTOM_ELEMENT_HANDLING: {
		tagNameCheck: (tagName) => tagName, // allow all tags with custom element format "xxx-yyy"
		attributeNameCheck: null, // default / standard attribute allow-list is used
		allowCustomizedBuiltInElements: true, // customized built-ins are allowed
	},
	
	// the USE_PROFILES setting will override the ALLOWED_TAGS setting so don't use them together
	USE_PROFILES: {html: true},
};

// for High Restricted Mode HtmlPluginOpMode.HighRestricted
const hrModeConfig = {
	WHOLE_DOCUMENT: true,
	ADD_TAGS: [ 'link', 'meta', 'slot' ],
	ADD_ATTR: [ 'charset', 'content', 'http-equiv', 'sandbox', 'shadowroot' ],
	ADD_DATA_URI_TAGS: ['a', 'area', 'img', 'link'],
	
	// allow external protocol handlers in URL attributes (default is false, be careful, XSS risk)
	// by default only http, https, ftp, ftps, tel, mailto, callto, cid and xmpp are allowed.
	// ALLOW_UNKNOWN_PROTOCOLS: true,
	ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|cid|xmpp|app):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
	// extend the existing array of elements that are safe for URI-like values (be careful, XSS risk)
	//ADD_URI_SAFE_ATTR: ['my-attr']
	
	CUSTOM_ELEMENT_HANDLING: {
		tagNameCheck: (tagName) => tagName, // allow all tags with custom element format "xxx-yyy"
		attributeNameCheck: null, // default / standard attribute allow-list is used
		allowCustomizedBuiltInElements: true, // customized built-ins are allowed
	},
};

// for Balance Mode HtmlPluginOpMode.Balance
export const BM_ALLOWED_ATTRS = [
	// default allowed attributes of sanitize-html
	'center', 'target',

	// extra allowed attributes from DOMPurify
	// https://github.com/cure53/DOMPurify/blob/main/src/attrs.js
	'accept', 'action', 'align', 'alt', 'autocapitalize', 'autocomplete', 'autopictureinpicture', 'autoplay', 'background', 'bgcolor', 'border', 'capture', 'cellpadding', 'cellspacing', 'checked', 'cite', 'class', 'clear', 'color', 'cols', 'colspan', 'command', 'commandfor', 'controls', 'controlslist', 'coords', 'crossorigin', 'datetime', 'decoding', 'default', 'dir', 'disabled', 'disablepictureinpicture',   'disableremoteplayback', 'download', 'draggable', 'enctype', 'enterkeyhint', 'exportparts', 'face', 'for', 'headers', 'height', 'hidden', 'high', 'href', 'hreflang', 'id', 'inert', 'inputmode', 'integrity', 'ismap','kind', 'label', 'lang', 'list', 'loading', 'loop', 'low', 'max', 'maxlength', 'media', 'method', 'min','minlength', 'multiple', 'muted', 'name', 'nonce', 'noshade', 'novalidate', 'nowrap', 'open', 'optimum', 'pattern', 'placeholder', 'playsinline', 'popover', 'popovertarget', 'popovertargetaction', 'poster', 'preload', 'pubdate', 'radiogroup', 'readonly', 'rel', 'required', 'rev', 'reversed', 'role', 'rows', 'rowspan', 'spellcheck', 'scope', 'selected', 'shape',  'size', 'sizes', 'slot', 'span', 'srclang', 'start', 'src', 'srcset', 'step', 'style', 'summary',  'tabindex', 'title', 'translate', 'type', 'usemap', 'valign', 'value', 'width', 'wrap', 'xmlns',
	// SVG
	'accent-height', 'accumulate', 'additive', 'alignment-baseline', 'amplitude', 'ascent', 'attributename',  'attributetype', 'azimuth', 'basefrequency', 'baseline-shift', 'begin', 'bias', 'by', 'class', 'clip', 'clippathunits', 'clip-path', 'clip-rule', 'color', 'color-interpolation', 'color-interpolation-filters', 'color-profile', 'color-rendering', 'cx', 'cy', 'd', 'dx', 'dy', 'diffuseconstant', 'direction', 'display', 'divisor', 'dur', 'edgemode', 'elevation', 'end', 'exponent', 'fill', 'fill-opacity', 'fill-rule', 'filter', 'filterunits', 'flood-color','flood-opacity', 'font-family', 'font-size', 'font-size-adjust', 'font-stretch', 'font-style', 'font-variant', 'font-weight', 'fx', 'fy', 'g1', 'g2', 'glyph-name', 'glyphref', 'gradientunits', 'gradienttransform', 'image-rendering', 'in', 'in2', 'k', 'k1', 'k2', 'k3', 'k4', 'kerning', 'keypoints', 'keysplines', 'keytimes', 'lengthadjust', 'letter-spacing', 'kernelmatrix', 'kernelunitlength', 'lighting-color', 'local', 'marker-end', 'marker-mid', 'marker-start', 'markerheight', 'markerunits', 'markerwidth', 'maskcontentunits', 'maskunits', 'mask', 'mask-type', 'mode', 'numoctaves', 'offset', 'operator', 'opacity', 'order', 'orient', 'orientation', 'origin', 'overflow', 'paint-order', 'path', 'pathlength', 'patterncontentunits', 'patterntransform', 'patternunits', 'pointer-events', 'points', 'preservealpha', 'preserveaspectratio', 'primitiveunits', 'r', 'rx', 'ry', 'radius', 'refx', 'refy', 'repeatcount', 'repeatdur', 'restart', 'result', 'rotate', 'scale', 'seed', 'shape-rendering', 'slope', 'specularconstant', 'specularexponent', 'spreadmethod', 'startoffset', 'stddeviation', 'stitchtiles', 'stop-color', 'stop-opacity', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-opacity', 'stroke', 'stroke-width', 'surfacescale', 'systemlanguage', 'tabindex', 'tablevalues', 'targetx', 'targety', 'transform', 'transform-origin', 'text-anchor', 'text-decoration', 'text-orientation', 'text-rendering', 'textlength', 'u1', 'u2', 'unicode', 'values', 'vector-effect', 'viewbox', 'visibility', 'version', 'vert-adv-y', 'vert-origin-x', 'vert-origin-y', 'word-spacing', 'wrap', 'writing-mode', 'xchannelselector', 'ychannelselector', 'x', 'x1', 'x2', 'y', 'y1', 'y2', 'z', 'zoomandpan',
	// mathML is supported by Obsidian/Chrome/Chromium after version 109+, ref: https://caniuse.com/mathml
	'accent', 'accentunder', 'bevelled', 'close', 'columnalign', 'columnlines', 'columnspacing', 'columnspan', 'denomalign', 'depth', 'displaystyle', 'encoding', 'fence', 'frame', 'largeop', 'length', 'linethickness', 'lquote', 'lspace', 'mathbackground', 'mathcolor', 'mathsize', 'mathvariant', 'maxsize', 'minsize', 'movablelimits', 'notation', 'numalign', 'open', 'rowalign', 'rowlines', 'rowspacing', 'rspace', 'rquote', 'scriptlevel', 'scriptminsize', 'scriptsizemultiplier', 'selection', 'separator', 'separators', 'stretchy', 'subscriptshift', 'supscriptshift', 'symmetric', 'voffset',
	// XML
	'xlink:href', 'xml:id', 'xlink:title', 'xml:space', 'xmlns:xlink',

	// default allowed attributes by this plugin
	'async', 'charset', 'collapse', 'collapsed', 'content', 'data', 'defer', 'external', 'frameborder', 'http-equiv', 'property', 'sandbox', 'scoped', 'scrolling', 'shadowroot', 'text', 'url', 'var',
	'aria-*', 'data-*', 'href-*', 'src-*', 'style-*',
];

