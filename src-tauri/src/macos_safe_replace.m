#import <Foundation/Foundation.h>
#import <CoreText/CoreText.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>

// macl은 수동 setxattr 대신 OS safe-save 정책에 맡겨. 원문/속성값/userInfo는 출력하지 않아.
int nw_macos_safe_replace(const char *original, const char *publication, int64_t *error_code) {
    @autoreleasepool {
        if (error_code) *error_code = 0;
        @try {
            NSURL *oldURL = [NSURL fileURLWithFileSystemRepresentation:original isDirectory:NO relativeToURL:nil];
            NSURL *newURL = [NSURL fileURLWithFileSystemRepresentation:publication isDirectory:NO relativeToURL:nil];
            if (!oldURL || !newURL) {
                if (error_code) *error_code = -1;
                return 0;
            }
            NSError *error = nil;
            BOOL replaced = [[[NSFileManager alloc] init] replaceItemAtURL:oldURL
                withItemAtURL:newURL backupItemName:nil options:0 resultingItemURL:NULL error:&error];
            if (!replaced && error_code) *error_code = error ? (int64_t)error.code : -1;
            return replaced ? 1 : 0;
        } @catch (NSException *exception) {
            (void)exception;
            if (error_code) *error_code = -2;
            return 0;
        }
    }
}

// 메모 폴더 파일을 사용자 휴지통으로 옮겨. Finder의 되돌려 놓기로 복구할 수 있어.
int nw_macos_trash(const char *path, int64_t *error_code) {
    @autoreleasepool {
        if (error_code) *error_code = 0;
        @try {
            NSURL *url = [NSURL fileURLWithFileSystemRepresentation:path isDirectory:NO relativeToURL:nil];
            if (!url) {
                if (error_code) *error_code = -1;
                return 0;
            }
            NSError *error = nil;
            BOOL moved = [[[NSFileManager alloc] init] trashItemAtURL:url resultingItemURL:nil error:&error];
            if (!moved && error_code) *error_code = error ? (int64_t)error.code : -1;
            return moved ? 1 : 0;
        } @catch (NSException *exception) {
            (void)exception;
            if (error_code) *error_code = -2;
            return 0;
        }
    }
}

// 설치된 글꼴 family와 현재 언어의 표시 이름을 [[family, label], ...] JSON으로 돌려줘. 호출자가 free해.
char *nw_macos_font_families_json(void) {
    @autoreleasepool {
        @try {
            NSArray<NSString *> *families = CFBridgingRelease(CTFontManagerCopyAvailableFontFamilyNames());
            if (!families) return NULL;
            NSMutableArray *out = [NSMutableArray arrayWithCapacity:families.count];
            for (NSString *family in families) {
                if (family.length == 0 || [family hasPrefix:@"."]) continue;
                NSString *label = family;
                CTFontDescriptorRef descriptor = CTFontDescriptorCreateWithAttributes((__bridge CFDictionaryRef)@{(__bridge NSString *)kCTFontFamilyNameAttribute: family});
                if (descriptor) {
                    NSString *localized = CFBridgingRelease(CTFontDescriptorCopyLocalizedAttribute(descriptor, kCTFontFamilyNameAttribute, NULL));
                    if (localized.length > 0) label = localized;
                    CFRelease(descriptor);
                }
                [out addObject:@[family, label]];
            }
            NSData *data = [NSJSONSerialization dataWithJSONObject:out options:0 error:nil];
            if (!data) return NULL;
            char *buffer = malloc(data.length + 1);
            if (!buffer) return NULL;
            memcpy(buffer, data.bytes, data.length);
            buffer[data.length] = 0;
            return buffer;
        } @catch (NSException *exception) {
            (void)exception;
            return NULL;
        }
    }
}
