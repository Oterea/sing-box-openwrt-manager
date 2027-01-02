include $(TOPDIR)/rules.mk

PKG_VERSION:=2.2.17
PKG_RELEASE:=1
PKG_LICENSE:=GPL-3.0-or-later
LUCI_TITLE:=LuCI support for sing-box OpenWrt Manager
LUCI_DEPENDS:=+luci-base +sing-box-openwrt-manager +rpcd-mod-ucode +ucode-mod-uci +ucode-mod-digest
LUCI_PKGARCH:=all

define Build/Prepare/luci-app-sing-box-openwrt-manager
	sh ./stage-assets.sh "$(PKG_BUILD_DIR)" "$(PKG_VERSION)-r$(PKG_RELEASE)"
endef

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
