import Foundation
import Security

func fail(_ status: OSStatus) -> Never {
    FileHandle.standardError.write(Data("Keychain error \(status)\n".utf8))
    exit(1)
}
guard CommandLine.arguments.count == 3 else { exit(2) }
let operation = CommandLine.arguments[1]
let account = CommandLine.arguments[2]
let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "OCC-Futures",
    kSecAttrAccount as String: account
]
switch operation {
case "save":
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard !data.isEmpty && data.count < 65536 else { exit(2) }
    var status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
    if status == errSecItemNotFound {
        var add = query
        add[kSecValueData as String] = data
        status = SecItemAdd(add as CFDictionary, nil)
    }
    if status != errSecSuccess { fail(status) }
case "load", "exists":
    var find = query
    find[kSecMatchLimit as String] = kSecMatchLimitOne
    find[kSecReturnData as String] = operation == "load"
    var result: CFTypeRef?
    let status = SecItemCopyMatching(find as CFDictionary, &result)
    if status == errSecItemNotFound { exit(3) }
    if status != errSecSuccess { fail(status) }
    if operation == "load", let data = result as? Data { FileHandle.standardOutput.write(data) }
case "delete":
    let status = SecItemDelete(query as CFDictionary)
    if status != errSecSuccess && status != errSecItemNotFound { fail(status) }
default: exit(2)
}
