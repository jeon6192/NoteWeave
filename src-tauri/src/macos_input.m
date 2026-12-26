#import <Foundation/Foundation.h>

void noteweave_enable_key_repeat(void) {
    @autoreleasepool {
        // 앱 도메인의 값은 명시된 전역 값보다 우선해.
        [[NSUserDefaults standardUserDefaults] setBool:NO forKey:@"ApplePressAndHoldEnabled"];
    }
}
