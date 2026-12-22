import SwiftUI

// MARK: - Reusable Form & Confirmation Cards

struct AccountFormCard: View {
    @ObservedObject var store: AgentManagerStore

    var body: some View {
        let agentId = store.accountFormAgentId
        let report = store.agentReport(agentId)
        let agentName = report?.name ?? agentId
        let isAddMode = store.accountSheetMode == .addNew
        let supportsAutoLogin = report?.supportsAutoLogin ?? false
        let loginHint = report?.loginHint

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("\(agentName) · \(isAddMode ? "登录新账号" : "保存当前登录")")
                    .font(.system(size: 11.5, weight: .semibold))
                Spacer()
                Button {
                    store.closeAccountForm()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundColor(.secondary)
                        .frame(width: 20, height: 20)
                        .background(Color.primary.opacity(0.06))
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
            }

            if isAddMode {
                if supportsAutoLogin {
                    Text("自动注销并打开终端登录，完成后自动捕获快照。")
                        .font(.system(size: 10))
                        .foregroundColor(.secondary)
                } else {
                    let hintSuffix = loginHint.map { "（\($0)）" } ?? ""
                    Text("暂不支持自动登录\(hintSuffix)，请先在客户端登录新账号后保存当前。")
                        .font(.system(size: 10))
                        .foregroundColor(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            TextField("别名（如 personal / work）", text: $store.newAlias)
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)
                .disabled(store.isAddingAccount)
            TextField("邮箱备注（可选）", text: $store.newEmail)
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)
                .disabled(store.isAddingAccount)
            TextField("计划备注（如 Pro / Team，可选）", text: $store.newNote)
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)
                .disabled(store.isAddingAccount)

            if store.isAddingAccount {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text("等待终端登录完成...")
                        .font(.system(size: 10.5))
                        .foregroundColor(AMTheme.accentBlue)
                    Spacer()
                    Button("取消") { store.cancelAddAccount() }
                        .controlSize(.mini)
                }
            } else if isAddMode && supportsAutoLogin {
                HStack(spacing: 8) {
                    Button {
                        store.saveCurrentAccount(
                            agentId: agentId,
                            alias: store.newAlias,
                            email: store.newEmail,
                            note: store.newNote
                        )
                    } label: {
                        Text("保存当前")
                            .font(.system(size: 11))
                    }
                    .controlSize(.small)
                    .buttonStyle(.bordered)
                    .disabled(store.newAlias.trimmingCharacters(in: .whitespaces).isEmpty || store.isSwitching)

                    Spacer()

                    Button {
                        store.addAccountViaLogin(
                            agentId: agentId,
                            alias: store.newAlias,
                            email: store.newEmail,
                            note: store.newNote
                        )
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "terminal")
                                .font(.system(size: 10))
                            Text("打开终端登录")
                                .font(.system(size: 11, weight: .semibold))
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(store.newAlias.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            } else {
                HStack {
                    Spacer()
                    Button("取消") { store.closeAccountForm() }
                        .controlSize(.small)
                    Button("保存当前账号") {
                        store.saveCurrentAccount(
                            agentId: agentId,
                            alias: store.newAlias,
                            email: store.newEmail,
                            note: store.newNote
                        )
                    }
                    .controlSize(.small)
                    .buttonStyle(.borderedProminent)
                    .disabled(store.newAlias.trimmingCharacters(in: .whitespaces).isEmpty || store.isSwitching)
                }
            }
        }
        .padding(11)
        .background(AMTheme.accentBlue.opacity(0.10))
        .clipShape(RoundedRectangle(cornerRadius: AMTheme.cardRadius, style: .continuous))
    }
}

struct ProfileEditCard: View {
    @ObservedObject var store: AgentManagerStore

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("编辑账号 · \(store.editingAlias ?? "")")
                    .font(.system(size: 11.5, weight: .semibold))
                Text(store.agentName(store.editingAgentId ?? ""))
                    .font(.system(size: 10))
                    .foregroundColor(.secondary)
                Spacer()
                Button {
                    store.cancelEdit()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundColor(.secondary)
                        .frame(width: 20, height: 20)
                        .background(Color.primary.opacity(0.06))
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
            }
            TextField("邮箱备注", text: $store.editEmail)
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)
            TextField("计划 / 备注", text: $store.editNote)
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)
            HStack {
                Spacer()
                Button("取消") { store.cancelEdit() }
                    .controlSize(.small)
                Button("保存修改") { store.saveEdit() }
                    .controlSize(.small)
                    .buttonStyle(.borderedProminent)
                    .disabled(store.isSwitching)
            }
        }
        .padding(11)
        .background(AMTheme.accentBlue.opacity(0.10))
        .clipShape(RoundedRectangle(cornerRadius: AMTheme.cardRadius, style: .continuous))
    }
}

struct DeleteConfirmCard: View {
    @ObservedObject var store: AgentManagerStore
    let target: PendingDelete

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "trash.fill")
                    .font(.system(size: 11))
                    .foregroundColor(AMTheme.danger)
                Text("确认移除账号 \(target.alias)？")
                    .font(.system(size: 11.5, weight: .semibold))
                Spacer()
            }
            Text("将移除 \(store.agentName(target.agentId)) 中该账号的 Keychain 快照，无法撤销。")
                .font(.system(size: 10))
                .foregroundColor(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Spacer()
                Button("取消") { store.cancelDeleteAccount() }
                    .controlSize(.small)
                Button("确认删除") { store.confirmDeleteAccount() }
                    .controlSize(.small)
                    .buttonStyle(.borderedProminent)
                    .tint(AMTheme.danger)
            }
        }
        .padding(11)
        .background(AMTheme.danger.opacity(0.11))
        .clipShape(RoundedRectangle(cornerRadius: AMTheme.cardRadius, style: .continuous))
    }
}

