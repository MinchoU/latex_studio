// LaTeX Studio — native macOS shell: starts the local server if needed and shows it in a WKWebView window.
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>

static NSString *kURL = @"http://127.0.0.1:5050/";
// menu language follows the system (Korean if preferred, else English)
static BOOL kKo = NO;
static NSString *L(NSString *en, NSString *ko) { return kKo ? ko : en; }

@interface AppDelegate : NSObject <NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, NSWindowDelegate, WKDownloadDelegate>
@property (strong) NSWindow *window;
@property (strong) WKWebView *web;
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

- (void)loadApp {
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    if (![self serverUp]) {
      [self startServer];
      for (int i = 0; i < 50 && ![self serverUp]; i++) usleep(200000);
    }
    dispatch_async(dispatch_get_main_queue(), ^{
      NSURL *u = self.web.URL && [self.web.URL.host isEqualToString:@"127.0.0.1"] ? self.web.URL : [NSURL URLWithString:kURL];
      [self.web loadRequest:[NSURLRequest requestWithURL:u]];
    });
  });
}

- (void)applicationDidFinishLaunching:(NSNotification *)n {
  [self buildMenu];
  WKWebViewConfiguration *cfg = [WKWebViewConfiguration new];
  cfg.websiteDataStore = [WKWebsiteDataStore defaultDataStore];
  [cfg.preferences setValue:@YES forKey:@"developerExtrasEnabled"];
  self.web = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 1500, 950) configuration:cfg];
  self.web.UIDelegate = self;
  self.web.navigationDelegate = self;
  if (@available(macOS 13.3, *)) self.web.inspectable = YES;
  self.web.allowsMagnification = YES;

  self.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1500, 950)
      styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
      backing:NSBackingStoreBuffered defer:NO];
  self.window.title = @"LaTeX Studio";
  self.window.contentView = self.web;
  self.window.delegate = self;
  self.window.releasedWhenClosed = NO;
  self.window.tabbingMode = NSWindowTabbingModeDisallowed;
  [self.window center];
  [self.window setFrameAutosaveName:@"MainWindow"];
  [self.window makeKeyAndOrderFront:nil];
  [NSApp activateIgnoringOtherApps:YES];
  [self loadApp];
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)a hasVisibleWindows:(BOOL)v {
  [self.window makeKeyAndOrderFront:nil];
  return YES;
}
- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)a { return NO; }

// keep the window title in sync with the page (<title> shows the project)
- (void)webView:(WKWebView *)w didFinishNavigation:(WKNavigation *)nav {
  if (w.title.length) self.window.title = w.title;
  [w addObserver:self forKeyPath:@"title" options:0 context:nil];
}
- (void)observeValueForKeyPath:(NSString *)k ofObject:(id)o change:(NSDictionary *)c context:(void *)ctx {
  if (self.web.title.length) self.window.title = self.web.title;
}
- (void)webView:(WKWebView *)w didFailProvisionalNavigation:(WKNavigation *)nav withError:(NSError *)e {
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{ [self loadApp]; });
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

// links that leave the app (window.open, target=_blank, external hosts) → default browser
- (WKWebView *)webView:(WKWebView *)w createWebViewWithConfiguration:(WKWebViewConfiguration *)c forNavigationAction:(WKNavigationAction *)a windowFeatures:(WKWindowFeatures *)f {
  if (a.request.URL) [[NSWorkspace sharedWorkspace] openURL:a.request.URL];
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
  [op beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse r) { h(r == NSModalResponseOK ? op.URLs : nil); }];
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
  [self loadApp];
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
  [win addItemWithTitle:L(@"Close", @"닫기") action:@selector(performClose:) keyEquivalent:@"w"];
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
