include $(TOPDIR)/rules.mk

PKG_NAME:=sing-box-openwrt-manager
PKG_VERSION:=2.0.0
PKG_RELEASE:=1
PKG_LICENSE:=GPL-3.0-or-later

include $(INCLUDE_DIR)/package.mk

# Keep the core as an APK runtime dependency. The full and tiny providers
# otherwise introduce a Kconfig cycle and force an unrelated Go build.
define Package/sing-box-openwrt-manager
  PKGARCH:=$(if $(SBM_ARCH),$(SBM_ARCH),$(ARCH_PACKAGES))
  SECTION:=net
  CATEGORY:=Network
  TITLE:=sing-box service manager for OpenWrt
  URL:=https://github.com/Oterea/sing-box-openwrt-manager
  EXTRA_DEPENDS:=sing-box (>=1.0.0)
  DEPENDS:=+ca-bundle +flock +ucode +ucode-mod-uci
endef

define Package/sing-box-openwrt-manager/conffiles
/etc/config/sing-box-openwrt-manager
endef

define Build/Compile
	$(CURDIR)/compile.sh $(if $(SBM_ARCH),$(SBM_ARCH),$(ARCH_PACKAGES)) "$(PKG_BUILD_DIR)/manager"
endef

define Package/sing-box-openwrt-manager/install
	$(INSTALL_DIR) $(1)/etc/config $(1)/etc/init.d $(1)/usr/share/sing-box-openwrt-manager $(1)/lib/upgrade/keep.d
	$(INSTALL_DIR) $(1)/etc/sing-box-openwrt-manager/profiles $(1)/etc/sing-box-openwrt-manager/subscriptions $(1)/etc/sing-box-openwrt-manager/run $(1)/etc/sing-box-openwrt-manager/backups
	$(INSTALL_CONF) ./files/sing-box-openwrt-manager.conf $(1)/etc/config/sing-box-openwrt-manager
	$(INSTALL_BIN) ./files/sing-box-openwrt-manager.init $(1)/etc/init.d/sing-box-openwrt-manager
	$(INSTALL_BIN) ./files/clock.sh $(1)/usr/share/sing-box-openwrt-manager/clock.sh
	$(INSTALL_DIR) $(1)/usr/bin
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/manager $(1)/usr/bin/sing-box-openwrt-manager
	$(INSTALL_BIN) ./files/procd.sh $(1)/usr/share/sing-box-openwrt-manager/
	$(INSTALL_DATA) ./files/config.uc $(1)/usr/share/sing-box-openwrt-manager/
	$(INSTALL_DATA) ./files/sing-box-openwrt-manager.upgrade $(1)/lib/upgrade/keep.d/sing-box-openwrt-manager
endef

$(eval $(call BuildPackage,sing-box-openwrt-manager))
