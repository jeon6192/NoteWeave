// 기존 Tao delegate를 교체하지 않고 누락된 종료 확인만 추가해.
#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <stdbool.h>
#include <stdio.h>

// 0: 취소, 1: 바로 종료, 2: 창의 확인이 끝난 뒤 답해.
static int (*noteweave_termination_requested)(void) = NULL;

static NSApplicationTerminateReply noteweave_should_terminate(id receiver, SEL selector, NSApplication *sender) {
    (void)receiver;
    (void)selector;
    (void)sender;
    switch (noteweave_termination_requested ? noteweave_termination_requested() : 0) {
        case 1: return NSTerminateNow;
        case 2: return NSTerminateLater;
        default: return NSTerminateCancel;
    }
}

void noteweave_reply_termination(bool terminate) {
    // 답을 기다리는 동안 AppKit이 다른 모드로 실행 루프를 돌려서 common modes에 넣어.
    CFRunLoopPerformBlock(CFRunLoopGetMain(), kCFRunLoopCommonModes, ^{
        [NSApp replyToApplicationShouldTerminate:terminate];
    });
    CFRunLoopWakeUp(CFRunLoopGetMain());
}

bool noteweave_install_termination_guard(int (*callback)(void)) {
    if (![NSThread isMainThread] || NSApp.delegate == nil || callback == NULL) return false;
    Class delegate_class = object_getClass(NSApp.delegate);
    SEL selector = @selector(applicationShouldTerminate:);
    // 상위 delegate가 이미 구현하면 임의로 덮어쓰지 않고 앱 시작을 실패시켜.
    if (class_getInstanceMethod(delegate_class, selector) != NULL) return false;
    char encoding[32];
    snprintf(encoding, sizeof(encoding), "%s@:@", @encode(NSApplicationTerminateReply));
    noteweave_termination_requested = callback;
    if (!class_addMethod(delegate_class, selector, (IMP)noteweave_should_terminate, encoding)) {
        noteweave_termination_requested = NULL;
        return false;
    }
    return true;
}
