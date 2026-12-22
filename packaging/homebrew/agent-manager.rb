cask "agent-manager" do
  version "0.6.0"
  sha256 :no_check # Replace with release .sha256 value when publishing to a tap

  url "https://github.com/CalicoX/agent-manager/releases/download/v#{version}/Agent-Manager-v#{version}-macos.zip"
  name "Agent Manager"
  desc "macOS menubar app & CLI for AI Coding Agent multi-account switching and quota monitoring"
  homepage "https://github.com/CalicoX/agent-manager"

  depends_on macos: ">= :ventura"

  app "Agent Manager.app"

  postflight do
    system_command "/usr/bin/xattr",
                   args: ["-dr", "com.apple.quarantine", "#{appdir}/Agent Manager.app"],
                   sudo: false
  end

  zap trash: [
    "~/.config/agent-manager",
    "~/Library/LaunchAgents/com.agentmanager.menubar.plist",
  ]
end
