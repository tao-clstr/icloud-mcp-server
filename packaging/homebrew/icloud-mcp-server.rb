# Homebrew formula, prepared but NOT published. To use it, publish the npm package, then:
#   1. set `url` to the registry tarball of the released version
#   2. set `sha256` (curl -sL <url> | shasum -a 256)
#   3. put this file in a tap repository named homebrew-tap (Formula/icloud-mcp-server.rb)
# Users then run: brew install <owner>/tap/icloud-mcp-server
class IcloudMcpServer < Formula
  desc "Local MCP server for iCloud Mail, Calendar, Contacts and Reminders (credentials stay in the macOS Keychain)"
  homepage "https://github.com/tao-clstr/icloud-mcp-server"
  url "https://registry.npmjs.org/icloud-mcp-server/-/icloud-mcp-server-0.2.0.tgz"
  sha256 "REPLACE_WITH_TARBALL_SHA256"
  license "MIT"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  def caveats
    <<~EOS
      Next steps:
        icloud-mcp-server setup           # store your Apple ID and app-specific password in the Keychain
        icloud-mcp-server install-service # optional: run the claude.ai connector at login
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/icloud-mcp-server --version")
  end
end
