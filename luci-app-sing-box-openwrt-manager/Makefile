include $(TOPDIR)/rules.mk

PKG_VERSION:=1.0.1
PKG_RELEASE:=1
PKG_LICENSE:=GPL-3.0-or-later
LUCI_TITLE:=LuCI support for sing-box OpenWrt Manager
LUCI_DEPENDS:=+luci-base +sing-box-openwrt-manager +rpcd-mod-ucode +ucode-mod-uci +ucode-mod-digest
LUCI_PKGARCH:=all

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
