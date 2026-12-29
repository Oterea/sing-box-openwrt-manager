include $(TOPDIR)/rules.mk

PKG_NAME:=sing-box-openwrt-manager
PKG_VERSION:=0.1.0
PKG_RELEASE:=8
PKG_LICENSE:=GPL-3.0-or-later

include $(INCLUDE_DIR)/package.mk

# Keep the core as an APK runtime dependency. The full and tiny providers
# otherwise introduce a Kconfig cycle and force an unrelated Go build.
define Package/sing-box-openwrt-manager
  PKGARCH:=all
  SECTION:=net
  CATEGORY:=Network
  TITLE:=sing-box service manager for OpenWrt
  URL:=https://github.com/Oterea/sing-box-openwrt-manager
  EXTRA_DEPENDS:=sing-box (>=1.0.0)
  DEPENDS:=+curl +ca-bundle +flock +jsonfilter +ucode +ucode-mod-fs
endef

define Package/sing-box-openwrt-manager/conffiles
/etc/config/sing-box-openwrt-manager
endef

define Build/Compile
endef

define Package/sing-box-openwrt-manager/install
	$(INSTALL_DIR) $(1)/etc/config $(1)/etc/init.d $(1)/usr/share/sing-box-openwrt-manager $(1)/lib/upgrade/keep.d
	$(INSTALL_DIR) $(1)/etc/sing-box-openwrt-manager/profiles $(1)/etc/sing-box-openwrt-manager/subscriptions $(1)/etc/sing-box-openwrt-manager/run $(1)/etc/sing-box-openwrt-manager/backups
	$(INSTALL_CONF) ./files/sing-box-openwrt-manager.conf $(1)/etc/config/sing-box-openwrt-manager
	$(INSTALL_BIN) ./files/sing-box-openwrt-manager.init $(1)/etc/init.d/sing-box-openwrt-manager
	$(INSTALL_BIN) ./files/clock.sh $(1)/usr/share/sing-box-openwrt-manager/clock.sh
	$(INSTALL_DATA) ./files/manager.sh $(1)/usr/share/sing-box-openwrt-manager/manager.sh
	$(INSTALL_DATA) ./files/sockets.uc $(1)/usr/share/sing-box-openwrt-manager/sockets.uc
	$(INSTALL_DATA) ./files/cron.uc $(1)/usr/share/sing-box-openwrt-manager/cron.uc
	$(INSTALL_DATA) ./files/quota.uc $(1)/usr/share/sing-box-openwrt-manager/quota.uc
	$(INSTALL_DATA) ./files/check.uc $(1)/usr/share/sing-box-openwrt-manager/check.uc
	$(INSTALL_DATA) ./files/sing-box-openwrt-manager.upgrade $(1)/lib/upgrade/keep.d/sing-box-openwrt-manager
endef

$(eval $(call BuildPackage,sing-box-openwrt-manager))
