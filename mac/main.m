// LaTeX Studio — native macOS shell: starts the local server if needed and shows it in a WKWebView window.
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>

static NSString *kURL = @"http://127.0.0.1:5050/";
// menu language follows the system (Korean if preferred, else English)
static BOOL kKo = NO;
static NSString *L(NSString *en, NSString *ko) { return kKo ? ko : en; }

@interface AppDelegate : NSObject <NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, NSWindowDelegate, WKDownloadDelegate>
@property (strong) NSMutableArray<NSWindow *> *wins;   // every open window (each holds one WKWebView)
@property (strong) WKWebViewConfiguration *cfg;
@end

@implementation AppDelegate

- (BOOL)serverUp {
  NSMutableURLRequest *r = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:[kURL stringByAppendingString:@"api/projects"]]];
  r.timeoutInterval = 1;
  __block BOOL ok = NO;
  dispatch_semaphore_t sem = dispatch_semaphore_create(0);
  [[[NSURLSession sharedSession] dataTaskWithRequest:r completionHandler:^(NSData *d, NSURLResponse *resp, NSError *e) {
    ok = (e == nil && [(NSHTTPURLResponse *)resp statusCode] == 200);
    dispatch_semaphore_signal(sem);
  }] resume];
  dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
  return ok;
}

- (void)startServer {
  NSString *home = NSHomeDirectory();
  NSString *dir = [home stringByAppendingPathComponent:@"latex-studio"];
  NSString *logDir = [home stringByAppendingPathComponent:@".latex-studio"];
  [[NSFileManager defaultManager] createDirectoryAtPath:logDir withIntermediateDirectories:YES attributes:nil error:nil];
  // LATEX_STUDIO_DIR overrides where the server lives (default ~/latex-studio)
  NSString *envDir = [[NSProcessInfo processInfo] environment][@"LATEX_STUDIO_DIR"];
  if (envDir.length) dir = envDir;
  // a login shell gives the same PATH as the terminal (node, latexmk, claude, git); nohup + & so the server outlives the app
  NSString *cmd = [NSString stringWithFormat:@"cd '%@' && nohup node server.js >> '%@/server.log' 2>&1 &", dir, logDir];
  NSTask *t = [NSTask new];
  t.launchPath = @"/bin/zsh";
  t.arguments = @[@"-lc", cmd];
  [t launch];
  [t waitUntilExit];
}

// make sure the server runs, then load url (or keep the page's own URL) in web
- (void)load:(WKWebView *)web url:(NSURL *)url {
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    if (![self serverUp]) {
      [self startServer];
      for (int i = 0; i < 50 && ![self serverUp]; i++) usleep(200000);
    }
    dispatch_async(dispatch_get_main_queue(), ^{
      NSURL *u = url ?: (web.URL && [web.URL.host isEqualToString:@"127.0.0.1"] ? web.URL : [NSURL URLWithString:kURL]);
      [web loadRequest:[NSURLRequest requestWithURL:u]];
    });
  });
}

// the web view of the frontmost window (menu actions apply to it)
- (WKWebView *)web {
  NSWindow *w = NSApp.keyWindow ?: NSApp.mainWindow ?: self.wins.firstObject;
  return [w.contentView isKindOfClass:[WKWebView class]] ? (WKWebView *)w.contentView : (WKWebView *)self.wins.firstObject.contentView;
}

// a new window; cfg is the one WebKit hands over for window.open, else the shared one
- (WKWebView *)newWindowWithConfig:(WKWebViewConfiguration *)cfg {
  WKWebView *web = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 1500, 950) configuration:cfg ?: self.cfg];
  web.UIDelegate = self;
  web.navigationDelegate = self;
  if (@available(macOS 13.3, *)) web.inspectable = YES;
  web.allowsMagnification = YES;
  [web addObserver:self forKeyPath:@"title" options:0 context:nil];

  NSWindow *win = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1500, 950)
      styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
      backing:NSBackingStoreBuffered defer:NO];
  win.title = @"LaTeX Studio";
  win.contentView = web;
  win.delegate = self;
  win.releasedWhenClosed = NO;
  win.tabbingMode = NSWindowTabbingModeDisallowed;
  NSWindow *front = NSApp.keyWindow ?: self.wins.lastObject;
  if (!self.wins.count) { [win center]; [win setFrameAutosaveName:@"MainWindow"]; }
  else if (front) { [win setFrame:front.frame display:NO]; [win setFrameTopLeftPoint:[win cascadeTopLeftFromPoint:NSMakePoint(NSMinX(front.frame), NSMaxY(front.frame))]]; }
  [self.wins addObject:win];
  [win makeKeyAndOrderFront:nil];
  return web;
}

- (void)applicationDidFinishLaunching:(NSNotification *)n {
  [self buildMenu];
  self.wins = [NSMutableArray new];
  self.cfg = [WKWebViewConfiguration new];
  self.cfg.websiteDataStore = [WKWebsiteDataStore defaultDataStore];
  [self.cfg.preferences setValue:@YES forKey:@"developerExtrasEnabled"];
  self.cfg.preferences.javaScriptCanOpenWindowsAutomatically = YES; // only our own pages can open windows (see createWebView)
#ifdef SELFTEST
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 7 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
    [self newWindow:nil];
    [self.wins.firstObject.contentView evaluateJavaScript:@"window.open('/#p=' + encodeURIComponent(location.hash.includes('demo') ? '' : '" SELFTEST "'), '_blank'); 1" completionHandler:nil];
  });
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 16 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
    for (NSWindow *w in self.wins) printf("WIN %s | %s\n", w.title.UTF8String, ((WKWebView *)w.contentView).URL.absoluteString.UTF8String);
    [self.wins.lastObject performClose:nil];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{ printf("after close: %lu windows\n", (unsigned long)self.wins.count); fflush(stdout); exit(0); });
  });
#endif
  // reopen the windows that were open at last quit (project URL + frame), back to front
  NSArray *saved = [[NSUserDefaults standardUserDefaults] arrayForKey:@"OpenWindows"];
  for (NSDictionary *d in saved) {
    if (![d isKindOfClass:[NSDictionary class]] || ![d[@"url"] hasPrefix:kURL]) continue;
    WKWebView *web = [self newWindowWithConfig:nil];
    if (d[@"frame"]) [web.window setFrame:NSRectFromString(d[@"frame"]) display:YES];
    [self load:web url:[NSURL URLWithString:d[@"url"]]];
  }
  if (!self.wins.count) [self load:[self newWindowWithConfig:nil] url:nil];
  [NSApp activateIgnoringOtherApps:YES];
}

- (void)applicationWillTerminate:(NSNotification *)n {
  NSMutableArray *out = [NSMutableArray new];
  for (NSWindow *w in [NSApp.orderedWindows reverseObjectEnumerator]) {   // back to front, so the front window is restored last (on top)
    if (![self.wins containsObject:w] || !w.isVisible) continue;
    NSURL *u = ((WKWebView *)w.contentView).URL;
    if (u && [u.absoluteString hasPrefix:kURL]) [out addObject:@{ @"url": u.absoluteString, @"frame": NSStringFromRect(w.frame) }];
  }
  [[NSUserDefaults standardUserDefaults] setObject:out forKey:@"OpenWindows"];
  [[NSUserDefaults standardUserDefaults] synchronize];
}

// File ▸ New Window (⌘N): opens the project picker in a new window
- (void)newWindow:(id)s { [self load:[self newWindowWithConfig:nil] url:[NSURL URLWithString:[kURL stringByAppendingString:@"#pick"]]]; }

- (BOOL)applicationShouldHandleReopen:(NSApplication *)a hasVisibleWindows:(BOOL)v {
  if (!v) [self.wins.firstObject makeKeyAndOrderFront:nil];
  return YES;
}
- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)a { return NO; }

// closing: extra windows go away for good; the last one is only hidden so the Dock icon brings it back
- (void)windowWillClose:(NSNotification *)n {
  NSWindow *win = n.object;
  if (self.wins.count <= 1) return;
  WKWebView *web = (WKWebView *)win.contentView;
  if ([web isKindOfClass:[WKWebView class]]) { [web removeObserver:self forKeyPath:@"title"]; [web stopLoading]; web.UIDelegate = nil; web.navigationDelegate = nil; }
  dispatch_async(dispatch_get_main_queue(), ^{ [self.wins removeObject:win]; });
}

// keep each window's title in sync with its page (<title> shows the project)
- (void)observeValueForKeyPath:(NSString *)k ofObject:(id)o change:(NSDictionary *)c context:(void *)ctx {
  WKWebView *w = o;
  if (w.title.length) w.window.title = w.title;
}
- (void)webView:(WKWebView *)w didFailProvisionalNavigation:(WKNavigation *)nav withError:(NSError *)e {
  if (e.code == NSURLErrorCancelled) return;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{ [self load:w url:nil]; });
}
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)w { [w reload]; }

// "Content-Disposition: attachment" responses (↓ PDF) → save to ~/Downloads and reveal
- (void)webView:(WKWebView *)w decidePolicyForNavigationResponse:(WKNavigationResponse *)r decisionHandler:(void (^)(WKNavigationResponsePolicy))h {
  NSHTTPURLResponse *hr = [r.response isKindOfClass:[NSHTTPURLResponse class]] ? (NSHTTPURLResponse *)r.response : nil;
  NSString *cd = hr.allHeaderFields[@"Content-Disposition"];
  if ((cd && [cd.lowercaseString hasPrefix:@"attachment"]) || !r.canShowMIMEType) { h(WKNavigationResponsePolicyDownload); return; }
  h(WKNavigationResponsePolicyAllow);
}
- (void)webView:(WKWebView *)w navigationResponse:(WKNavigationResponse *)r didBecomeDownload:(WKDownload *)d { d.delegate = self; }
- (void)webView:(WKWebView *)w navigationAction:(WKNavigationAction *)a didBecomeDownload:(WKDownload *)d { d.delegate = self; }
- (void)download:(WKDownload *)d decideDestinationUsingResponse:(NSURLResponse *)resp suggestedFilename:(NSString *)name completionHandler:(void (^)(NSURL *))h {
  NSURL *dl = [[NSFileManager defaultManager] URLsForDirectory:NSDownloadsDirectory inDomains:NSUserDomainMask].firstObject;
  NSString *base = name.stringByDeletingPathExtension, *ext = name.pathExtension;
  NSURL *u = [dl URLByAppendingPathComponent:name];
  for (int i = 1; [[NSFileManager defaultManager] fileExistsAtPath:u.path]; i++)
    u = [dl URLByAppendingPathComponent:[NSString stringWithFormat:@"%@ (%d)%@%@", base, i, ext.length ? @"." : @"", ext]];
  objc_setAssociatedObject(d, "dest", u, OBJC_ASSOCIATION_RETAIN);
  h(u);
}
- (void)downloadDidFinish:(WKDownload *)d {
  NSURL *u = objc_getAssociatedObject(d, "dest");
  if (u) [[NSWorkspace sharedWorkspace] activateFileViewerSelectingURLs:@[u]];
}
- (void)download:(WKDownload *)d didFailWithError:(NSError *)e resumeData:(NSData *)rd { NSLog(@"download failed: %@", e); }

// window.open / target=_blank: the app's own pages open in a new app window, anything else in the default browser
- (WKWebView *)webView:(WKWebView *)w createWebViewWithConfiguration:(WKWebViewConfiguration *)c forNavigationAction:(WKNavigationAction *)a windowFeatures:(WKWindowFeatures *)f {
  NSURL *u = a.request.URL;
  if (u && [u.host isEqualToString:@"127.0.0.1"] && ![u.path hasPrefix:@"/api/"]) return [self newWindowWithConfig:c];
  if (u) [[NSWorkspace sharedWorkspace] openURL:u];
  return nil;
}
- (void)webView:(WKWebView *)w decidePolicyForNavigationAction:(WKNavigationAction *)a decisionHandler:(void (^)(WKNavigationActionPolicy))h {
  NSURL *u = a.request.URL;
  if (a.targetFrame.isMainFrame && u && ![u.host isEqualToString:@"127.0.0.1"] && ![u.scheme isEqualToString:@"about"]) {
    [[NSWorkspace sharedWorkspace] openURL:u]; h(WKNavigationActionPolicyCancel); return;
  }
  h(WKNavigationActionPolicyAllow);
}

// <input type=file>
- (void)webView:(WKWebView *)w runOpenPanelWithParameters:(WKOpenPanelParameters *)p initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(NSArray<NSURL *> *))h {
  NSOpenPanel *op = [NSOpenPanel openPanel];
  op.allowsMultipleSelection = p.allowsMultipleSelection;
  op.canChooseDirectories = NO;
  [op beginSheetModalForWindow:w.window completionHandler:^(NSModalResponse r) { h(r == NSModalResponseOK ? op.URLs : nil); }];
}

// JS dialogs
- (void)webView:(WKWebView *)w runJavaScriptAlertPanelWithMessage:(NSString *)m initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(void))h {
  NSAlert *al = [NSAlert new]; al.messageText = m; [al runModal]; h();
}
- (void)webView:(WKWebView *)w runJavaScriptConfirmPanelWithMessage:(NSString *)m initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(BOOL))h {
  NSAlert *al = [NSAlert new]; al.messageText = m; [al addButtonWithTitle:L(@"OK", @"확인")]; [al addButtonWithTitle:L(@"Cancel", @"취소")];
  h([al runModal] == NSAlertFirstButtonReturn);
}
- (void)webView:(WKWebView *)w runJavaScriptTextInputPanelWithPrompt:(NSString *)p defaultText:(NSString *)d initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(NSString *))h {
  NSAlert *al = [NSAlert new]; al.messageText = p; [al addButtonWithTitle:L(@"OK", @"확인")]; [al addButtonWithTitle:L(@"Cancel", @"취소")];
  NSTextField *tf = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 0, 300, 24)]; tf.stringValue = d ?: @""; al.accessoryView = tf;
  h([al runModal] == NSAlertFirstButtonReturn ? tf.stringValue : nil);
}

- (void)reloadPage:(id)s { [self.web reload]; }
- (void)zoomIn:(id)s { self.web.pageZoom = MIN(self.web.pageZoom + 0.1, 3); }
- (void)zoomOut:(id)s { self.web.pageZoom = MAX(self.web.pageZoom - 0.1, 0.5); }
- (void)zoomReset:(id)s { self.web.pageZoom = 1; }
- (void)openInBrowser:(id)s { [[NSWorkspace sharedWorkspace] openURL:self.web.URL ?: [NSURL URLWithString:kURL]]; }
- (void)restartServer:(id)s {
  NSTask *t = [NSTask new]; t.launchPath = @"/usr/bin/pkill"; t.arguments = @[@"-f", @"node server.js"]; [t launch]; [t waitUntilExit];
  usleep(500000);
  for (NSWindow *win in self.wins) [self load:(WKWebView *)win.contentView url:nil];
}

- (void)buildMenu {
  NSMenu *bar = [NSMenu new];
  NSMenuItem *appItem = [NSMenuItem new]; [bar addItem:appItem];
  NSMenu *app = [NSMenu new];
  [app addItemWithTitle:L(@"About LaTeX Studio", @"LaTeX Studio 정보") action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
  [app addItem:[NSMenuItem separatorItem]];
  [app addItemWithTitle:L(@"Restart server", @"서버 재시작") action:@selector(restartServer:) keyEquivalent:@""];
  [app addItem:[NSMenuItem separatorItem]];
  [app addItemWithTitle:L(@"Hide LaTeX Studio", @"LaTeX Studio 가리기") action:@selector(hide:) keyEquivalent:@"h"];
  [app addItemWithTitle:L(@"Quit LaTeX Studio", @"LaTeX Studio 종료") action:@selector(terminate:) keyEquivalent:@"q"];
  appItem.submenu = app;

  NSMenuItem *fileItem = [NSMenuItem new]; [bar addItem:fileItem];
  NSMenu *file = [[NSMenu alloc] initWithTitle:L(@"File", @"파일")];
  [file addItemWithTitle:L(@"New Window", @"새 창") action:@selector(newWindow:) keyEquivalent:@"n"];
  [file addItem:[NSMenuItem separatorItem]];
  [file addItemWithTitle:L(@"Close Window", @"창 닫기") action:@selector(performClose:) keyEquivalent:@"w"];
  fileItem.submenu = file;

  NSMenuItem *editItem = [NSMenuItem new]; [bar addItem:editItem];
  NSMenu *edit = [[NSMenu alloc] initWithTitle:L(@"Edit", @"편집")];
  [edit addItemWithTitle:L(@"Undo", @"실행 취소") action:@selector(undo:) keyEquivalent:@"z"];
  [edit addItemWithTitle:L(@"Redo", @"실행 복귀") action:@selector(redo:) keyEquivalent:@"Z"];
  [edit addItem:[NSMenuItem separatorItem]];
  [edit addItemWithTitle:L(@"Cut", @"오려두기") action:@selector(cut:) keyEquivalent:@"x"];
  [edit addItemWithTitle:L(@"Copy", @"복사하기") action:@selector(copy:) keyEquivalent:@"c"];
  [edit addItemWithTitle:L(@"Paste", @"붙여넣기") action:@selector(paste:) keyEquivalent:@"v"];
  [edit addItemWithTitle:L(@"Select All", @"전체 선택") action:@selector(selectAll:) keyEquivalent:@"a"];
  editItem.submenu = edit;

  NSMenuItem *viewItem = [NSMenuItem new]; [bar addItem:viewItem];
  NSMenu *view = [[NSMenu alloc] initWithTitle:L(@"View", @"보기")];
  [view addItemWithTitle:L(@"Reload", @"새로고침") action:@selector(reloadPage:) keyEquivalent:@"r"];
  [view addItem:[NSMenuItem separatorItem]];
  [view addItemWithTitle:L(@"Zoom In", @"확대") action:@selector(zoomIn:) keyEquivalent:@"="];
  [view addItemWithTitle:L(@"Zoom Out", @"축소") action:@selector(zoomOut:) keyEquivalent:@"-"];
  [view addItemWithTitle:L(@"Actual Size", @"실제 크기") action:@selector(zoomReset:) keyEquivalent:@"0"];
  [view addItem:[NSMenuItem separatorItem]];
  [view addItemWithTitle:L(@"Open in Browser", @"브라우저에서 열기") action:@selector(openInBrowser:) keyEquivalent:@""];
  [view addItemWithTitle:L(@"Full Screen", @"전체 화면") action:@selector(toggleFullScreen:) keyEquivalent:@"f"].keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagControl;
  viewItem.submenu = view;

  NSMenuItem *winItem = [NSMenuItem new]; [bar addItem:winItem];
  NSMenu *win = [[NSMenu alloc] initWithTitle:L(@"Window", @"윈도우")];
  [win addItemWithTitle:L(@"Minimize", @"최소화") action:@selector(performMiniaturize:) keyEquivalent:@"m"];
  winItem.submenu = win;
  NSApp.windowsMenu = win;
  NSApp.mainMenu = bar;
}
@end

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    kKo = [[NSLocale preferredLanguages].firstObject hasPrefix:@"ko"];
    NSString *port = [[NSProcessInfo processInfo] environment][@"PORT"];
    if (port.length) kURL = [NSString stringWithFormat:@"http://127.0.0.1:%@/", port];
    NSApplication *app = [NSApplication sharedApplication];
    AppDelegate *d = [AppDelegate new];
    app.delegate = d;
    [app setActivationPolicy:NSApplicationActivationPolicyRegular];
    [app run];
  }
  return 0;
}
